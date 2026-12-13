import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

const execute=promisify(execFile);
it.each([
  'test_sql_mismatch_restores_sources_before_writers',
  'test_writer_failure_keeps_new_data_and_never_rolls_back_to_stale_sources',
  'test_other_project_volume_is_rejected_before_stopping_any_service',
  'test_image_change_is_rejected_before_backup_or_stopping_services',
  'test_backup_failure_leaves_running_sources_untouched',
  'test_permission_error_identifies_file_owner_and_mode_without_reading_contents',
  'test_existing_plaintext_target_is_rejected_before_backup_and_writer_stop',
  'test_finalize_preserves_sources_if_a_target_volume_is_plaintext',
  'test_recovery_refuses_running_project_before_unlock_or_creation',
  'test_recovery_refuses_a_missing_postgresql_cluster_instead_of_initializing_one',
  'test_recovery_uses_recorded_backup_image_and_recreates_only_runtime_services',
  'test_finalize_prechecks_every_reference_before_removing_any_volume',
  'test_guard_keeps_image_defaults_explicit_entrypoints_and_custom_commands',
])('encrypted volume migration: %s',async(name)=>{
  const result=await execute('python3',[resolve('tests/fixtures/volume-encryption/failure-cases.py'),
    resolve('deploy/encrypted-volumes.py'),`Failures.${name}`]);
  expect(result.stderr).toMatch(/\bOK\b/);
});
