import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GuildId, Secret, noopLogger } from '@picket/kernel';
import { PostgresGuildSettingsRepository } from '@picket/guild';
import { PostgresLeaseStore } from '@picket/coordination';
import { normalizeDispatch, createDiscordBotRest } from '@picket/discord';
import { createTestDatabase, queryAsAdmin } from '@picket/testing';
import { createDashboardServer, DiskVoiceBuffer, PostgresStatsStore, VoiceCollector,
  type VoiceObservation, type DashboardIdentityProvider } from '../src';

it('demonstrates exact stationary voice role changes, dashboard opt-out and erasure across SQL, disk replay and snapshots', async () => {
  const G='700000000000000001',U='300000000000000001',R='400000000000000001',C='600000000000000001';
  const database = await createTestDatabase();
  const directory = await mkdtemp(join(tmpdir(), 'picket-compliance-scenario-'));
  const base = Date.now()-600_000;
  let at = new Date(base), sequence=0;
  const clock=()=>at, advance=(seconds:number)=>{at=new Date(base+seconds*1000);};
  const store = new PostgresStatsStore(database.handle.db, clock);
  // Distinct instances share actual files, matching the bot/dashboard boundary.
  const collectorBuffer = new DiskVoiceBuffer(directory, undefined, clock);
  const dashboardBuffer = new DiskVoiceBuffer(directory, undefined, clock);
  const rest = createDiscordBotRest(new Secret('synthetic-unused-token'));
  const lookup = jest.spyOn(rest,'get').mockResolvedValue({ roles:[R],user:{id:U,username:'Fresh identity'} });
  const collector = new VoiceCollector(store,collectorBuffer,noopLogger,clock,rest);
  const identity:DashboardIdentityProvider={exchange:async()=>({token:'synthetic-oauth',expiresIn:3600}),
    user:async()=>({id:U,name:'Test participant'}),guilds:async()=>[{id:G,name:'Test guild',permissions:'0',owner:false}],
    guildNames:async()=>[],memberRoles:async()=>[R],teamMember:async()=>false};
  const app=createDashboardServer({db:database.handle.db,store,identity,buffer:dashboardBuffer,now:clock,
    applicationId:'900000000000000001',origin:'https://stats.example.org',encryptionSecret:'synthetic-key',logger:noopLogger});
  try {
    await new PostgresGuildSettingsRepository(database.handle.db).findOrCreate(GuildId.assert(G));
    await store.configure(G,U,{memberRoles:[R],enabled:true});
    await queryAsAdmin(database,'UPDATE stats_settings SET enabled_at=$1 WHERE guild_id=$2',[new Date(base-1000),G]);
    const lease=(await new PostgresLeaseStore(database.handle.db).acquire('gateway:shard:0','compliance-fixture',120_000))!;
    await collector.connectionChanged(0,true,lease);
    const deliver=async(t:string,d:unknown)=>{
      const event=normalizeDispatch({op:0,t,d,s:++sequence} as Parameters<typeof normalizeDispatch>[0],0,1);
      expect(event).not.toBeNull();
      await collector.handle(event!,{key:`scenario:${sequence}`,shardId:0,at:clock(),replayed:false,lease});
    };
    await deliver('GUILD_CREATE',{id:G,name:'Test guild',afk_channel_id:null,channels:[{id:C,name:'Voice'}],
      members:[{user:{id:U,username:'Test participant'},roles:[R]}],voice_states:[{user_id:U,channel_id:C}]});
    expect(await store.openUserIds(G)).toEqual(new Set([U]));
    advance(30);
    await deliver('GUILD_MEMBER_UPDATE',{guild_id:G,user:{id:U,username:'Test participant'},roles:[]});
    expect(await store.openUserIds(G)).toEqual(new Set());
    advance(50);
    await deliver('GUILD_MEMBER_UPDATE',{guild_id:G,user:{id:U,username:'Test participant'},roles:[R]});
    expect(await store.openUserIds(G)).toEqual(new Set([U]));
    expect(lookup).not.toHaveBeenCalled();
    expect(await queryAsAdmin(database,'SELECT channel_id,started_at,ended_at,current_roles FROM stats_voice_segments ORDER BY started_at')).toEqual([
      {channel_id:C,started_at:new Date(base),ended_at:new Date(base+30_000),current_roles:[]},
      {channel_id:C,started_at:new Date(base+50_000),ended_at:null,current_roles:[R]},
    ]);
    const start=await app.inject('/auth/discord');
    const state=new URL(start.headers.location!).searchParams.get('state')!;
    const callback=await app.inject({url:`/auth/callback?state=${state}&code=synthetic`,headers:{cookie:`__Host-picket_oauth=${state}`}});
    expect(callback.statusCode).toBe(302);
    const cookie=`__Host-picket_session=${callback.cookies.find(c=>c.name==='__Host-picket_session')!.value}`;
    const csrf=(await app.inject({url:'/api/session',headers:{cookie}})).json<{csrf:string}>().csrf;
    const privacy=(optedOut:boolean,erase=false)=>app.inject({method:'POST',url:'/api/privacy',
      payload:{guild:G,optedOut,erase,...(erase?{confirm:'DELETE'}:{})},
      headers:{cookie,origin:'https://stats.example.org','x-picket-csrf':csrf}});
    advance(70);expect((await privacy(true)).statusCode).toBe(200);
    advance(71);await deliver('GUILD_MEMBER_UPDATE',{guild_id:G,user:{id:U,username:'Must be ignored'},roles:[R]});
    await collector.tick();
    expect(await store.openUserIds(G)).toEqual(new Set());
    expect(await queryAsAdmin(database,'SELECT name FROM stats_users')).toEqual([{name:'Test participant'}]);
    const scope={kind:'self',guildId:G,userId:U} as const;
    const period=()=>({from:new Date(base-1000),to:clock()});
    expect((await store.report(scope,period())).seconds).toBe(50);
    advance(80);expect((await privacy(false)).statusCode).toBe(200);
    advance(110);await collector.tick();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await store.openUserIds(G)).toEqual(new Set([U]));
    expect(await queryAsAdmin(database,'SELECT name FROM stats_users')).toEqual([{name:'Fresh identity'}]);
    const pending:VoiceObservation={key:'pending-before-erasure',guildId:G,userId:U,channelId:C,channelName:'Voice',
      roles:[R],name:'Fresh identity',bot:false,shardId:0,quality:'replayed',at:clock().toISOString()};
    await collectorBuffer.append(pending);expect((await dashboardBuffer.status()).count).toBe(1);
    await store.refreshAdminSnapshot();
    const global={kind:'global',guildId:null,userId:U} as const;
    expect((await store.adminReport(global,period())).activeUsers).toBe(1);
    advance(111);expect((await privacy(true,true)).statusCode).toBe(200);
    for (const table of ['stats_users','stats_voice_segments','stats_voice_events','stats_voice_presence'])
      expect(await queryAsAdmin(database,`SELECT user_id FROM ${table} WHERE user_id=$1`,[U])).toEqual([]);
    expect((await collectorBuffer.status()).count).toBe(0);
    await expect(store.adminReport(global,period())).rejects.toMatchObject({message:'stats_snapshot_pending'});
    await store.refreshAdminSnapshot();
    expect((await store.adminReport(global,period())).activeUsers).toBe(0);
    expect((await store.report(scope,period())).seconds).toBe(0);
    advance(120);expect((await privacy(false)).statusCode).toBe(200);
    // Both independent safeguards reject an old event even after opt-in.
    await collectorBuffer.append(pending);await store.observe(pending,lease);
    expect((await collectorBuffer.status()).count).toBe(0);
    expect((await store.report(scope,period())).seconds).toBe(0);
    advance(150);await collector.tick();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(await queryAsAdmin(database,'SELECT started_at FROM stats_voice_segments')).toEqual([{started_at:clock()}]);
  } finally {
    await app.close();await database.drop();await rm(directory,{recursive:true,force:true});
  }
},30_000);
