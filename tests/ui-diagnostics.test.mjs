import {test,mock,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {FrameRecovery,uiFailureLocation} from '../src/core/ui-diagnostics.ts';
afterEach(()=>mock.timers.reset());
test('a failed frame can restart, with bounded backoff instead of a stuck running flag',()=>{
 mock.timers.enable({apis:['setTimeout']});const recovery=new FrameRecovery();let restarts=0;
 assert.equal(recovery.failed(()=>restarts++),true);assert.equal(recovery.waiting,true);
 recovery.failed(()=>restarts++);mock.timers.tick(999);assert.equal(restarts,0);
 mock.timers.tick(1);assert.equal(restarts,1);assert.equal(recovery.waiting,false);
 assert.equal(recovery.failed(()=>restarts++),false);mock.timers.tick(1999);assert.equal(restarts,1);mock.timers.tick(1);assert.equal(restarts,2);
 for(let i=0;i<10;i++){recovery.failed(()=>restarts++);mock.timers.tick(15000);assert.equal(recovery.waiting,false);}
 recovery.succeeded();assert.equal(recovery.failed(()=>restarts++),true);mock.timers.tick(1000);assert.equal(recovery.waiting,false);
});
test('UI diagnostics omit private error messages and keep only the error type and call locations',()=>{
 const error=new TypeError('secret prompt and token');error.stack='TypeError: secret prompt and token\n    at drawFrame (http://tauri.localhost/assets/main.js:20:5)';
 assert.equal(uiFailureLocation(error),'TypeError | at drawFrame (http://tauri.localhost/assets/main.js:20:5)');
 assert.equal(uiFailureLocation('private response'),'non-error (string)');
});
