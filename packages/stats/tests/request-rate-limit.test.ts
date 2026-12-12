import { noopLogger } from '@picket/kernel';
import { createDashboardServer, type DashboardOptions } from '../src';
import { RequestRateLimit } from '../src/infrastructure/request-rate-limit';

it('enforces a fixed cooldown and resets only after expiry',()=>{
  const limit=new RequestRateLimit(2,60_000,3);
  expect(limit.consume('one',0)).toBeNull();expect(limit.consume('one',1000)).toBeNull();
  expect(limit.consume('one',2000)).toBe(58);expect(limit.consume('one',59_500)).toBe(1);
  expect(limit.consume('one',60_000)).toBeNull();
});

it('evicts old counters at capacity without refusing unrelated users or resetting active counters',()=>{
  const limit=new RequestRateLimit(1,60_000,2);
  expect(limit.consume('active',0)).toBeNull();expect(limit.consume('old',1)).toBeNull();
  expect(limit.consume('active',2)).toBe(60);
  expect(limit.consume('new',3)).toBeNull();expect(limit.consume('active',4)).toBe(60);
  for(let n=0;n<100;n++)expect(limit.consume(`new-${n}`,5+n)).toBeNull();
});

it('cannot reset the callback IP quota by rotating arbitrary session or OAuth cookies',async()=>{
  const app=createDashboardServer({db:{},store:{},identity:{},buffer:{},applicationId:'900000000000000001',
    origin:'https://stats.example.org',encryptionSecret:'fixture',logger:noopLogger} as DashboardOptions);
  try{
    for(let n=0;n<90;n++){
      const r=await app.inject({url:'/auth/callback',remoteAddress:'198.51.100.10',
        headers:{cookie:`__Host-picket_session=forged-${n}; __Host-picket_oauth=forged-${n}`,'x-forwarded-for':`203.0.113.${n}`}});
      expect(r.statusCode).toBe(400);
    }
    const blocked=await app.inject({url:'/auth/callback',remoteAddress:'198.51.100.10',headers:{cookie:'__Host-picket_session=another'}});
    expect(blocked.statusCode).toBe(429);expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await app.inject({url:'/auth/callback',remoteAddress:'198.51.100.11'})).statusCode).toBe(400);
  }finally{await app.close();}
});
