import { GuildId, Secret, noopLogger } from '@picket/kernel';
import { createDiscordBotRest, type GatewayEvent } from '@picket/discord';
import { VoiceCollector, type PostgresStatsStore, type StatsConfig, type VoiceObservation } from '../src';
import type { Lease } from '@picket/coordination';

const G='700000000000000001', U='300000000000000001', R='400000000000000001', C='600000000000000001';
const lease={name:'gateway:0',holder:'fixture',token:1n} as Lease;
function fixture(enabled=true) {
  const state={enabled,excluded:false,erasedAt:0,backlog:false,at:new Date('2026-12-12T10:00:00Z')};
  const observations: VoiceObservation[]=[];
  const open=new Set<string>();
  const config=():StatsConfig=>({guildId:G,enabled:state.enabled,roles:[R],excludedChannels:[],afkChannelId:null,changedAt:new Date(0)});
  const store={config:jest.fn(async()=>config()),guildIds:async()=>[G],channelNames:async()=>({[C]:'Voice'}),
    presence:async()=>[],metadata:async()=>{},rememberChannelNames:async()=>{},checkpoint:async()=>{},
    interrupt:async()=>{open.clear();},openUserIds:async()=>new Set(open),
    rememberMemberName:jest.fn(async()=>{}),rememberGuildName:async()=>{},
    nameTargets:async(_guild:string,kind:string,after:string)=>kind==='member'&&!after?[U]:[],
    observe:jest.fn(async(event:VoiceObservation)=>{
      observations.push(event);
      if(event.channelId&&event.roles.includes(R))open.add(event.userId);else open.delete(event.userId);
    })};
  const buffer={isExcluded:async()=>state.excluded,privacyState:async()=>({excluded:state.excluded,erasedAt:state.erasedAt}),
    append:async()=>{},erase:async()=>{},status:async()=>({bytes:0,count:0,oldest:null}),
    replay:async()=>{if(state.backlog)throw new Error('SQL offline');return 0;}};
  const rest=createDiscordBotRest(new Secret('unused'));
  const get=jest.spyOn(rest,'get').mockImplementation(async path=>path===`/guilds/${G}`
    ?{id:G,name:'Guild'}:{roles:[R],user:{id:U,username:'Fresh identity'}});
  const collector=new VoiceCollector(store as unknown as PostgresStatsStore,buffer,noopLogger,()=>state.at,rest);
  let sequence=0;
  const deliver=(event:GatewayEvent)=>collector.handle(event,{key:`fixture-${++sequence}`,shardId:0,at:state.at,replayed:false,lease});
  const snapshot=(roles:readonly string[]=[R])=>deliver({type:'guild_available',guildId:GuildId.assert(G),
    voiceSnapshot:{name:'Guild',afkChannelId:null,channels:{[C]:'Voice'},people:[{userId:U,channelId:C,roles,bot:false,name:'Old identity'}]}});
  const member=(name:string,roles:readonly string[]=[R])=>deliver({type:'voice_member',guildId:GuildId.assert(G),userId:U,roles,bot:false,name});
  const advance=(ms=31_000)=>{state.at=new Date(state.at.getTime()+ms);};
  return {state,observations,open,store,buffer,collector,get,deliver,snapshot,member,advance,
    connect:()=>collector.connectionChanged(0,true,lease)};
}

it('drops identities received while disabled and rehydrates connected people when enabled without another Gateway event',async()=>{
  const f=fixture(false);await f.connect();await f.snapshot();
  expect(f.observations).toHaveLength(0);expect(f.get).not.toHaveBeenCalled();
  f.state.enabled=true;f.advance();await f.collector.tick();
  expect(f.get).toHaveBeenCalledTimes(1);
  expect(f.observations).toHaveLength(1);
  expect(f.observations[0]).toMatchObject({name:'Fresh identity',roles:[R],channelId:C});
  expect(f.observations[0]).not.toHaveProperty('erasedAt');
});

it('forgets opt-out identities before checkpoint throttling and never updates their names from member events',async()=>{
  const f=fixture();await f.connect();await f.snapshot();await f.collector.tick();
  f.state.excluded=true;f.open.clear();f.advance(1);await f.collector.tick();
  await f.member('Name received during opt-out');
  expect(f.store.rememberMemberName).not.toHaveBeenCalled();expect(f.get).not.toHaveBeenCalled();
  f.state.excluded=false;f.advance();await f.collector.tick();
  expect(f.get).toHaveBeenCalledTimes(1);
  expect(f.observations.at(-1)?.name).toBe('Fresh identity');
  expect(f.observations.some(e=>e.name==='Name received during opt-out')).toBe(false);
});

it('processes another process erasure before SQL-backlog backoff and refreshes instead of reusing erased cached data',async()=>{
  const f=fixture();await f.connect();await f.snapshot();await f.collector.tick();
  f.advance(1);f.state.erasedAt=f.state.at.getTime();f.open.clear();f.state.backlog=true;
  await f.collector.tick();expect(f.get).not.toHaveBeenCalled();
  f.state.backlog=false;f.advance();await f.collector.tick();
  expect(f.get).toHaveBeenCalledTimes(1);expect(f.observations.at(-1)?.name).toBe('Fresh identity');
});

it('discards an identity lookup that finishes after opt-out in another process',async()=>{
  const f=fixture(false);await f.connect();await f.snapshot();f.state.enabled=true;
  let started!:()=>void,finish!:(value:unknown)=>void;
  const fetching=new Promise<void>(resolve=>{started=resolve;});
  f.get.mockImplementationOnce(async()=>{started();return new Promise(resolve=>{finish=resolve;});});
  const tick=f.collector.tick();await fetching;
  f.state.excluded=true;finish({roles:[R],user:{id:U,username:'Must be discarded'}});await tick;
  expect(f.observations).toHaveLength(0);
  f.state.excluded=false;f.advance();await f.collector.tick();
  expect(f.observations.at(-1)?.name).toBe('Fresh identity');
});

it('keeps historical name repair from repopulating a disabled collector cache',async()=>{
  const f=fixture();await f.connect();await f.snapshot();f.state.enabled=false;f.advance(30*60_000);
  await f.collector.tick();await f.collector.refreshMetadata();
  f.get.mockResolvedValueOnce({roles:[R],user:{id:U,username:'Identity after activation'}});
  f.state.enabled=true;f.open.clear();f.advance();await f.collector.tick();
  expect(f.observations.at(-1)?.name).toBe('Identity after activation');
});

it('retains exact role gains and losses without additional REST requests',async()=>{
  const f=fixture();await f.connect();await f.snapshot([]);
  f.advance(1);await f.member('Current identity',[R]);expect(f.open.has(U)).toBe(true);
  f.advance(1);await f.member('Current identity',[]);expect(f.open.has(U)).toBe(false);
  expect(f.get).not.toHaveBeenCalled();
});

it('discards an in-flight identity lookup when Stats are disabled before it finishes',async()=>{
  const f=fixture(false);await f.connect();await f.snapshot();f.state.enabled=true;
  let started!:()=>void,finish!:(value:unknown)=>void;
  const fetching=new Promise<void>(resolve=>{started=resolve;});
  f.get.mockImplementationOnce(async()=>{started();return new Promise(resolve=>{finish=resolve;});});
  const tick=f.collector.tick();await fetching;f.state.enabled=false;
  finish({roles:[R],user:{id:U,username:'Disabled before response'}});await tick;
  expect(f.observations).toHaveLength(0);
  f.state.enabled=true;f.advance();await f.collector.tick();
  expect(f.observations.at(-1)?.name).toBe('Fresh identity');
});

it('does not apply an old historical name lookup after another process erases the person',async()=>{
  const f=fixture();await f.connect();await f.snapshot();f.advance(30*60_000);
  let started!:()=>void,finish!:(value:unknown)=>void;
  const fetching=new Promise<void>(resolve=>{started=resolve;});
  f.get.mockImplementation(async path=>{
    if(path===`/guilds/${G}`)return {id:G,name:'Guild'};
    started();return new Promise(resolve=>{finish=resolve;});
  });
  const refresh=f.collector.refreshMetadata();await fetching;
  f.advance(1);f.state.erasedAt=f.state.at.getTime();f.open.clear();
  finish({user:{id:U,username:'Fetched before erasure'}});await refresh;
  expect(f.store.rememberMemberName).not.toHaveBeenCalled();
  f.get.mockResolvedValue({roles:[R],user:{id:U,username:'Identity after erasure'}});
  f.advance();await f.collector.tick();
  expect(f.observations.at(-1)?.name).toBe('Identity after erasure');
});

it('does not mistake cached fallback identity in a fresh partial voice event for post-erasure data',async()=>{
  const f=fixture();await f.connect();await f.snapshot();
  f.advance(1);f.state.erasedAt=f.state.at.getTime();f.open.clear();f.advance(1);
  await f.deliver({type:'voice_state',guildId:GuildId.assert(G),person:{userId:U,channelId:C,roles:[],rolesKnown:false,bot:false,name:U}});
  f.advance();await f.collector.tick();
  expect(f.get).toHaveBeenCalledTimes(1);expect(f.observations.at(-1)?.name).toBe('Fresh identity');
  expect(f.observations.slice(1).some(e=>e.name==='Old identity')).toBe(false);
});
