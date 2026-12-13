"""Fault-injection tests; no root, Docker daemon or storage commands execute."""
import importlib.util
import os
from pathlib import Path
import stat
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('picket_volume_migration', sys.argv.pop(1))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
real_guarded_services = module.guarded_services


class Failures(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='picket-crypto-fault-')
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        (self.base / 'secrets').mkdir(); (self.base / 'private').mkdir(); (self.base / 'mounted').mkdir()
        self.original = 'PICKET_IMAGE=original\n# original config preserved\n'
        (self.base / '.env').write_text(self.original); (self.base / '.env').chmod(0o640)
        self.state = {'project':'picket','phase':'prepared','mount':str(self.base/'mounted'),
                      'sources':[],'deployment_uid':os.getuid(),'deployment_gid':os.getgid()}
        self.mode = 'sql_mismatch'
        self.config = {'volumes':{},'services':{'postgres':{'image':'postgres:19-alpine'}}}
        self.compose = Mock(side_effect=self.compose_result)
        self.output = Mock(side_effect=self.command_result)
        self.run = Mock(return_value=types.SimpleNamespace(returncode=0,stdout='',stderr=''))
        self.fingerprint = Mock(side_effect=['before','different'])
        for name, value in {'DEPLOY':self.base,'unlock':Mock(),'guarded_services':Mock(return_value={}),
                            'project_config':Mock(return_value=('picket',self.config)),
                            'paths':lambda _:(self.base/'private',self.base/'private/state.json'),
                            'compose':self.compose,'output':self.output,'run':self.run,
                            'fingerprint':self.fingerprint,'wait_postgres':Mock(),'install_service':Mock()}.items():
            patcher=patch.object(module,name,value);patcher.start();self.addCleanup(patcher.stop)
        patcher=patch.dict(os.environ,{},clear=False);patcher.start();self.addCleanup(patcher.stop)

    def compose_result(self,*args):
        if args==('ps','-q','picket'):return 'bot'
        if args==('ps','-q','postgres'):return 'pg'
        if args==('--profile','*','ps','--services','--status','running'):return 'postgres\npicket'
        if self.mode=='after_writes' and args==('up','-d','--no-deps','--wait','picket'):
            raise module.VolumeError('writer health failed')
        return ''

    def command_result(self,*args,**_kwargs):
        if args[:3]==('docker','volume','ls'):return ''
        if args[:3]==('docker','ps','-q'):return ''
        if args[:4]==('docker','inspect','--format','{{.Config.Image}}'):
            return 'ghcr.io/fixture/picket@sha256:'+'a'*64
        if args[:4]==('docker','inspect','--format','{{.Image}}'):return 'postgres-sha'
        if args[:3]==('docker','image','inspect'):
            return 'other-sha' if self.mode=='wrong_image' else 'postgres-sha'
        if args[:3]==('docker','ps','-aq'):return 'foreign-container'
        if args[:3]==('docker','inspect','--format'):return 'other-project'
        raise AssertionError('unexpected process call in fixture')

    def test_sql_mismatch_restores_sources_before_writers(self):
        with self.assertRaisesRegex(module.VolumeError,'SQL facts'):
            module.migrate(self.state)
        self.assertEqual((self.base/'.env').read_text(),self.original)
        self.assertEqual(stat.S_IMODE((self.base/'.env').stat().st_mode),0o640)
        self.assertFalse((self.base/'secrets/encrypted_volumes_active').exists())
        self.assertEqual(self.state['phase'],'copy_failed')
        self.compose.assert_any_call('up','-d','--wait','picket','postgres')
        module.install_service.assert_not_called()

    def test_writer_failure_keeps_new_data_and_never_rolls_back_to_stale_sources(self):
        self.mode='after_writes';self.fingerprint.side_effect=['same','same']
        with self.assertRaisesRegex(module.VolumeError,'writer health'):
            module.migrate(self.state)
        self.assertIn('COMPOSE_FILE=',(self.base/'.env').read_text())
        self.assertTrue((self.base/'secrets/encrypted_volumes_active').exists())
        self.assertEqual(self.state['phase'],'needs_attention')
        self.assertNotIn(unittest.mock.call('up','-d','--wait','picket','postgres'),self.compose.call_args_list)

    def test_other_project_volume_is_rejected_before_stopping_any_service(self):
        self.state['sources']=[{'logical':'pgdata','old':'shared','source':'/never-read'}]
        self.config['volumes']={'pgdata':{'name':'shared'}}
        with self.assertRaisesRegex(module.VolumeError,'another project'):
            module.migrate(self.state)
        self.assertFalse(any(call.args and call.args[0]=='stop' for call in self.compose.call_args_list))
        self.run.assert_not_called()

    def test_image_change_is_rejected_before_backup_or_stopping_services(self):
        self.mode='wrong_image'
        with self.assertRaisesRegex(module.VolumeError,'image differs'):
            module.migrate(self.state)
        self.assertFalse(any(call.args and call.args[0]=='stop' for call in self.compose.call_args_list))
        self.run.assert_not_called()

    def test_backup_failure_leaves_running_sources_untouched(self):
        self.run.side_effect=module.VolumeError('backup failed')
        with self.assertRaisesRegex(module.VolumeError,'backup failed'):
            module.migrate(self.state)
        self.assertFalse(any(call.args and call.args[0]=='stop' for call in self.compose.call_args_list))
        self.assertEqual((self.base/'.env').read_text(),self.original)

    def test_permission_error_identifies_file_owner_and_mode_without_reading_contents(self):
        metadata=types.SimpleNamespace(st_mode=stat.S_IFREG|0o600,st_nlink=1,st_uid=1000)
        with patch.object(Path,'lstat',return_value=metadata):
            with self.assertRaisesRegex(module.VolumeError,r'picket\.luks: expected root uid=0 and mode 600; found uid=1000, mode=600'):
                module.assert_regular(Path('/private/picket.luks'))
        metadata.st_uid=0;metadata.st_mode=stat.S_IFREG|0o644
        with patch.object(Path,'lstat',return_value=metadata):
            with self.assertRaisesRegex(module.VolumeError,r'volume\.key: expected root uid=0 and mode 600; found uid=0, mode=644'):
                module.assert_regular(Path('/private/volume.key'))

    def test_finalize_prechecks_every_reference_before_removing_any_volume(self):
        self.state.update(phase='migrated',sources=[{'logical':'a','old':'old-a','source':'/a'},{'logical':'b','old':'old-b','source':'/b'}])
        self.output.side_effect=lambda *args: 'old-a\nold-b' if args[:3]==('docker','volume','ls') else 'still-referenced'
        with patch.object(module,'target_volumes'):
            with self.assertRaisesRegex(module.VolumeError,'still referenced'):
                module.finalize(self.state)
        self.assertFalse(any(call.args[:3]==('docker','volume','rm') for call in self.output.call_args_list))

    def test_existing_plaintext_target_is_rejected_before_backup_and_writer_stop(self):
        self.state['sources']=[{'logical':'traefik-acme','old':'old','source':None}]
        self.config['volumes']={'traefik-acme':{'name':'old'}}
        self.output.side_effect=lambda *args,**kw:'picket_enc_traefik_acme' if args[:3]==('docker','volume','ls') else self.command_result(*args,**kw)
        with patch.object(module,'json_output',return_value=[{'Driver':'local','Options':None}]):
            with self.assertRaisesRegex(module.VolumeError,'unexpected driver/options'):
                module.migrate(self.state)
        self.run.assert_not_called()
        self.assertFalse(any(call.args and call.args[0]=='stop' for call in self.compose.call_args_list))

    def test_finalize_preserves_sources_if_a_target_volume_is_plaintext(self):
        self.state.update(phase='migrated',sources=[{'logical':'traefik-acme','old':'old','source':'/old'}])
        self.output.side_effect=lambda *args:'picket_enc_traefik_acme\nold'
        with patch.object(module,'json_output',return_value=[{'Driver':'local','Options':None}]):
            with self.assertRaisesRegex(module.VolumeError,'unexpected driver/options'):
                module.finalize(self.state)
        self.assertFalse(any(call.args[:3]==('docker','volume','rm') for call in self.output.call_args_list))

    def test_recovery_refuses_running_project_before_unlock_or_creation(self):
        self.state['phase']='finalized'
        self.output.side_effect=lambda *a:'running-container'
        with self.assertRaisesRegex(module.VolumeError,'containers are running'):
            module.recover(self.state,'ghcr.io/fixture/picket@sha256:'+'a'*64)
        module.unlock.assert_not_called();self.run.assert_not_called()

    def test_recovery_refuses_a_missing_postgresql_cluster_instead_of_initializing_one(self):
        self.state['phase']='finalized'
        with self.assertRaisesRegex(module.VolumeError,'existing PostgreSQL 19 cluster'):
            module.recover(self.state,'ghcr.io/fixture/picket@sha256:'+'a'*64)
        self.run.assert_not_called()

    def test_recovery_uses_recorded_backup_image_and_recreates_only_runtime_services(self):
        self.state['phase']='finalized'
        cluster=self.base/'mounted/pgdata/19/docker';cluster.mkdir(parents=True)
        (cluster/'PG_VERSION').write_text('19')
        self.config['services']={name:{'restart':'unless-stopped','image':'fixture'} for name in ['postgres','picket','picket-stats']}
        self.config['services']['purge']={'restart':'no','image':'fixture'}
        self.compose.side_effect=lambda *a:'postgres\npicket\npicket-stats\npurge' if a==('config','--services') else ''
        image='ghcr.io/fixture/picket@sha256:'+'b'*64
        with patch.object(module,'target_volumes') as targets,patch.object(module,'refresh_guards') as refresh:
            module.recover(self.state,image)
        targets.assert_called_once_with(self.state,create=True);refresh.assert_called_once()
        self.assertEqual(self.state['image'],image)
        self.assertEqual(self.state['running'],['picket','picket-stats','postgres'])
        self.compose.assert_any_call('up','-d','--no-deps','--wait','postgres')
        self.compose.assert_any_call('up','-d','--no-deps','--wait','picket','picket-stats')
        self.assertFalse(any('migrate' in call.args for call in self.compose.call_args_list))

    def test_guard_keeps_image_defaults_explicit_entrypoints_and_custom_commands(self):
        self.state['storage_id']='a'*32
        config={'services':{
            'default':{'image':'fixture'},
            'custom_entrypoint':{'image':'fixture','entrypoint':['sh','/custom/start.sh']},
            'custom_command':{'image':'fixture','command':['--custom','value']},
        }}
        with patch.object(module,'json_output',return_value=[{'Config':{'Entrypoint':['original'],'Cmd':['default-command']}}]):
            result=real_guarded_services(self.state,config)
        self.assertEqual(result['default']['entrypoint'],['/picket-volume-guard','original'])
        self.assertEqual(result['default']['command'],['default-command'])
        self.assertEqual(result['custom_entrypoint']['entrypoint'],['/picket-volume-guard','sh','/custom/start.sh'])
        self.assertEqual(result['custom_entrypoint']['command'],[])
        self.assertEqual(result['custom_command']['command'],['--custom','value'])
        self.assertTrue(all(not mount['bind']['create_host_path'] for mount in result['default']['volumes']))


unittest.main()
