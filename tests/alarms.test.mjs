import {test,beforeEach,afterEach,mock} from "node:test";
import assert from "node:assert/strict";
import {installFakeDom} from "./fakedom.mjs";
installFakeDom();
const {Todos,dayOf,dueTasks,isDone} = await import("../src/core/todos.ts");
const {pendingAlarms,respondToAlarm,alarmTime} = await import("../src/core/alarms.ts");
const {Notices} = await import("../src/core/notifications.ts");
const {State} = await import("../src/core/state.ts");
const {Bridge} = await import("../src/core/bridge.ts");
const {buildAlarm,buildCompactAlarm} = await import("../src/views/alarm.ts");
const {AlarmTimeout} = await import("../src/island/alarm-timeout.ts");
const task=(id,extra={})=>({id,title:`Task ${id}`,time:"19:30",daily:false,doneDay:"",notifiedDay:dayOf(new Date()),...extra});
const addNotice=(id,extra={})=>Notices.add({key:`reminder/${id}/today`,kind:"reminders",source:"Nubo",title:`Task ${id}`,detail:"Reminder",important:true,target:"alarm",...extra});
beforeEach(()=>{Todos.tasks=[];Todos.notes=[];Todos.loaded=true;State.view="alarm";State.mode="expanded";State.pendingApproval=null;for(const n of [...Notices.items])Notices.remove(n.id);Notices.finishPresentation();});
afterEach(()=>{mock.timers.reset();Todos.tasks=[];Todos.loaded=false;State.view="overview";State.mode="compact";State.pendingApproval=null;});
const click=el=>el.fire("click");

test("the alarm avatar keeps hopping after its entrance instead of becoming static",async context=>{
  const {BotEngine}=await import("../src/nubo/engine.ts");
  context.mock.method(BotEngine.prototype,"draw",()=>{});
  context.mock.method(BotEngine.prototype,"update",()=>{});
  Todos.tasks=[task("moving")];const view=buildAlarm({collapse(){}});
  const shifts=[];const rotations=[];
  view.el.querySelector(".alarm-nubo").getContext=()=>({clearRect(){},save(){},restore(){},scale(){},translate(x,y){if(x===70)shifts.push(y)},rotate(value){rotations.push(value)}});
  view.sync();
  for(let frame=0;frame<240;frame++)assert.equal(view.tick(1000+frame*16),true);
  assert.ok(shifts.slice(170).some(y=>y<66),"the hop repeats after the first animation cycle");
  assert.ok(rotations.some(value=>Math.abs(value)>.03),"the whole character visibly rocks");
});

test("an unattended alarm folds after exactly 15 seconds without being reset by the same display",()=>{
  mock.timers.enable({apis:["setTimeout"]});let folded=0;const timer=new AlarmTimeout(()=>folded++);
  timer.show("first");mock.timers.tick(10000);timer.show("first");mock.timers.tick(4999);assert.equal(folded,0);
  mock.timers.tick(1);assert.equal(folded,1);timer.hide();
});
test("leaving for an urgent view cancels the old timeout; the next alarm gets a fresh period",()=>{
  mock.timers.enable({apis:["setTimeout"]});let folded=0;const timer=new AlarmTimeout(()=>folded++);
  timer.show("first");mock.timers.tick(14000);timer.hide();mock.timers.tick(30000);assert.equal(folded,0);
  timer.show("second");mock.timers.tick(15000);assert.equal(folded,1);
});
test("the progress bar deadline follows the real alarm timeout and clears on folding or cancellation",context=>{
  mock.timers.enable({apis:["setTimeout"]});let now=1000;
  context.mock.method(performance,"now",()=>now);
  const timer=new AlarmTimeout(()=>{});assert.equal(timer.dueAt,null);
  timer.show("a");assert.equal(timer.dueAt,16000);
  now=6000;timer.show("a");assert.equal(timer.dueAt,16000);
  timer.hide();assert.equal(timer.dueAt,null);
  timer.show("b");assert.equal(timer.dueAt,21000);
  mock.timers.tick(15000);assert.equal(timer.dueAt,null);
});
test("the compact chip keeps pending alarms visible and opening it never resolves them",()=>{
  Todos.tasks=[task("a"),task("b")];State.mode="compact";let opens=0;const chip=buildCompactAlarm(()=>opens++);chip.sync();
  assert.equal(chip.el.hidden,false);assert.match(chip.el.textContent,/Alarm/);assert.match(chip.el.textContent,/19:30/);assert.match(chip.el.textContent,/\+1/);
  click(chip.el);assert.equal(opens,1);assert.equal(pendingAlarms().length,2);
  State.mode="expanded";chip.sync();assert.equal(chip.el.hidden,true);
});
test("closing the card leaves the alarm and its historical notice unanswered",()=>{
  Todos.tasks=[task("a")];const notice=addNotice("a");let folds=0;const view=buildAlarm({collapse:()=>folds++});view.sync();
  click(view.el.querySelector(".alarm-dismiss"));assert.equal(folds,1);assert.equal(pendingAlarms().length,1);assert.equal(Notices.items.find(n=>n.id===notice.id).read,false);
});
test("completing one queued task preserves the next and only reads the matching notice",async context=>{
  context.mock.method(Bridge,"todoSave",async data=>data);Todos.tasks=[task("a"),task("b")];const a=addNotice("a"),b=addNotice("b");
  Notices.present("alarm");assert.equal(Notices.currentId("alarm"),a.id);
  assert.equal(await respondToAlarm("a","done"),true);assert.deepEqual(pendingAlarms().map(t=>t.id),["b"]);
  assert.equal(Notices.items.find(n=>n.id===a.id).read,true);assert.equal(Notices.items.find(n=>n.id===b.id).read,false);
});
test("snoozing for 5 or 10 minutes returns the alarm at the chosen time across midnight",async context=>{
  context.mock.method(Bridge,"todoSave",async data=>data);const now=new Date(2026,11,8,23,58);
  for(const minutes of [5,10]){Todos.tasks=[task("a",{notifiedDay:dayOf(now)})];assert.equal(await respondToAlarm("a",minutes,now),true);
    assert.equal(pendingAlarms().length,0);assert.equal(dueTasks(Todos.tasks,new Date(now.getTime()+minutes*60000-1)).length,0);
    assert.equal(dueTasks(Todos.tasks,new Date(now.getTime()+minutes*60000)).length,1);}
});
test("a repeating alarm keeps its cadence and a daily task returns the following day",async context=>{
  context.mock.method(Bridge,"todoSave",async data=>data);const next=Date.now()+3600000;Todos.tasks=[task("repeat",{repeatHours:1,nextReminderAt:next})];
  await respondToAlarm("repeat","done");assert.equal(Todos.tasks[0].nextReminderAt,next);assert.equal(Todos.tasks[0].notifiedDay,"");
  Todos.tasks=[task("daily",{daily:true})];await respondToAlarm("daily","done");assert.equal(isDone(Todos.tasks[0],dayOf(new Date())),true);
  const tomorrow=new Date();tomorrow.setDate(tomorrow.getDate()+1);assert.equal(isDone(Todos.tasks[0],dayOf(tomorrow)),false);
});
test("a failed save never removes the alarm or marks its notice as read",async context=>{
  context.mock.method(Bridge,"todoSave",async()=>null);Todos.tasks=[task("a")];const n=addNotice("a");
  assert.equal(await respondToAlarm("a","done"),false);assert.equal(pendingAlarms().length,1);assert.equal(Notices.items.find(item=>item.id===n.id).read,false);
});
test("the occurrence time of a snoozed alarm takes precedence over its original schedule",()=>{
  const current=task("a");Todos.tasks=[current];addNotice("a",{scheduledAt:new Date(2026,11,8,19,40).getTime()});
  assert.equal(alarmTime(current),"19:40");
});
test("a stale alarm button never acts on the next task",async context=>{
  const save=context.mock.method(Bridge,"todoSave",async data=>data);Todos.tasks=[task("a"),task("b")];const view=buildAlarm({collapse(){},setView(){}});view.sync();
  Todos.tasks=Todos.tasks.slice(1);click(view.el.querySelector(".primary"));await new Promise(resolve=>setImmediate(resolve));assert.equal(save.mock.callCount(),0);
});
test("a successful response advances to the next alarm instead of closing the queue",async context=>{
  context.mock.method(Bridge,"todoSave",async data=>data);Todos.tasks=[task("a"),task("b")];let folds=0;const views=[];
  const view=buildAlarm({collapse:()=>folds++,setView:v=>views.push(v)});view.sync();click(view.el.querySelector(".primary"));
  await new Promise(resolve=>setImmediate(resolve));view.sync();assert.equal(folds,0);assert.deepEqual(views,["alarm"]);assert.match(view.el.textContent,/Task b/);
});
test("a delayed alarm response never folds an urgent permission that opened meanwhile",async context=>{
  let finish;context.mock.method(Bridge,"todoSave",()=>new Promise(resolve=>{finish=resolve}));Todos.tasks=[task("a")];let folds=0;
  const view=buildAlarm({collapse:()=>folds++,setView:()=>folds++});view.sync();click(view.el.querySelector(".primary"));await Promise.resolve();
  State.view="approval";finish({tasks:[task("a",{doneDay:dayOf(new Date())})],notes:[]});await new Promise(resolve=>setImmediate(resolve));assert.equal(folds,0);assert.equal(State.view,"approval");
});
