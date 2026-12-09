import {test,mock} from "node:test";
import assert from "node:assert/strict";
import {Bridge} from "../src/core/bridge.ts";
import {State} from "../src/core/state.ts";
import {Todos} from "../src/core/todos.ts";
import {Notices} from "../src/core/notifications.ts";
import {registerTodoReminders} from "../src/island/todo.ts";
import {respondToAlarm,alarmTime} from "../src/core/alarms.ts";
test("delivery opens the alarm card and snoozing creates a separate unread occurrence",async context=>{
  mock.timers.enable({apis:["Date","setTimeout"],now:new Date(2026,11,8,19,30)});
  try{
    Todos.tasks=[];Todos.notes=[];Todos.loaded=false;State.paused=false;State.pendingApproval=null;State.mode="compact";State.view="overview";
    const task={id:"delivery",title:"Review delivery",time:"19:30",daily:false,doneDay:"",notifiedDay:""};
    context.mock.method(Bridge,"todoLoad",async()=>({tasks:[task],notes:[]}));
    context.mock.method(Bridge,"todoSave",async data=>data);
    const views=[];registerTodoReminders({alert:view=>views.push(view),reveal(){}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(views,["alarm"]);const original=Notices.items.find(item=>item.key.startsWith("reminder/delivery/"));
    assert.equal(original.target,"alarm");assert.equal(original.title,"Review delivery");assert.equal(alarmTime(Todos.tasks[0]),"19:30");
    assert.equal(await respondToAlarm("delivery",5),true);
    mock.timers.tick(5*60000);await new Promise(resolve=>setImmediate(resolve));
    const occurrences=Notices.items.filter(item=>item.key.startsWith("reminder/delivery/"));
    assert.equal(occurrences.length,2);assert.equal(occurrences.find(item=>item.id===original.id).read,true);
    assert.equal(occurrences.find(item=>item.id!==original.id).read,false);assert.equal(alarmTime(Todos.tasks[0]),"19:35");
    assert.deepEqual(views,["alarm","alarm"]);
  }finally{mock.timers.reset();Todos.tasks=[];Todos.notes=[];Todos.loaded=false;}
});
