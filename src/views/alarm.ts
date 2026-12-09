import { alarmTime, pendingAlarms, respondToAlarm } from "../core/alarms";
import { State } from "../core/state";
import { Sound } from "../core/sound";
import { BotEngine, hexToRGB } from "../nubo/engine";
import { h, svg } from "./dom";
import { ICONS } from "./icons";
import { t, tl, type Msg } from "../i18n/i18n";
import type { ViewActions, ViewHost } from "./views";

export function buildAlarm(actions: ViewActions): ViewHost {
  const engine = new BotEngine();
  engine.bodyColor = hexToRGB("#b6a0ef");
  engine.setState("idle", true);
  engine.setOutfit("none", false);
  const canvas = h("canvas", {class:"alarm-nubo",width:280,height:280,"aria-hidden":"true"});
  const title = h("strong", {class:"alarm-task-title"});
  const time = h("span", {class:"alarm-time"});
  const count = h("span", {class:"alarm-queue-count"});
  const error = h("span", {class:"alarm-error",role:"status"});
  const buttons: HTMLButtonElement[] = [];
  let shown = "";
  let previousFrame = 0;
  let motionTime = 0;
  let busy = false;
  const respond = async (action: "done" | 5 | 10) => {
    const task = pendingAlarms().find(task => task.id === shown);
    if (!task || busy) return;
    busy = true; error.textContent = "";
    actions.alarmResponding?.(true);
    buttons.forEach(button => button.disabled = true);
    const ok = await respondToAlarm(task.id, action);
    busy = false; buttons.forEach(button => button.disabled = false);
    actions.alarmResponding?.(false);
    if (!ok) { error.textContent = t("Error"); Sound.play("error"); return; }
    Sound.play(action === "done" ? "approve" : "blip");
    State.notify();
    if (State.view !== "alarm") return;
    if (pendingAlarms().length) actions.setView("alarm");
    else actions.collapse();
  };
  const action = (label: string | Msg, primary: boolean, value: "done" | 5 | 10) => {
    const button = h("button",{class:primary?"alarm-action primary":"alarm-action",type:"button",onclick:()=>void respond(value)},
      svg(value === "done" ? ICONS.check : ICONS.timer,15,{stroke:value === "done" ? 2 : undefined}), h("span",{text:label}));
    buttons.push(button); return button;
  };
  const el = h("div",{class:"view alarm-view"},h("section",{class:"alarm-card"},
    h("button",{class:"alarm-dismiss icon-btn",type:"button","aria-label":tl("Close"),onclick:()=>actions.collapse()},svg(ICONS.xmark,16)),
    h("div",{class:"alarm-body"},h("div",{class:"alarm-character"},canvas,h("span",{class:"alarm-rays","aria-hidden":"true"},h("i"),h("i"),h("i"))),
      h("div",{class:"alarm-copy"},h("div",{class:"alarm-heading"},h("span",{class:"alarm-icon"},svg(ICONS.alarm,24,{stroke:1.8})),h("h2",{text:tl("Alarm")}),count),
        h("p",{class:"alarm-subtitle",text:tl("Time's up")}),h("div",{class:"alarm-task"},title,time),error)),
    h("div",{class:"alarm-actions"},action(tl("Mark as done"),true,"done"),action("+5 min",false,5),action("+10 min",false,10))));
  const paint = (dt: number, animate = true) => {
    const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!ctx) return;
    motionTime += dt;
    // Draw the whole character moving, independently of CSS animation rules on
    // the island. The short double hop repeats while the alarm awaits a reply.
    const phase = motionTime % 2.8;
    const hop = animate && phase < 1.2 ? Math.abs(Math.sin(phase / 1.2 * Math.PI * 2)) : 0;
    const tilt = animate && phase < 1.2 ? Math.sin(phase / 1.2 * Math.PI * 4) * .045 : 0;
    ctx.clearRect(0,0,280,280);ctx.save();ctx.scale(2,2);
    ctx.translate(70,70-hop*6);ctx.rotate(tilt);ctx.translate(-70,-70);
    engine.update(dt);engine.draw(ctx,140,140);ctx.restore();
  };
  return {el,sync(){
    const queue=pendingAlarms(),task=queue[0];
    title.textContent=task?.title??"";title.title=task?.title??"";time.textContent=task?alarmTime(task):"";
    count.textContent=queue.length>1?`1 / ${queue.length}`:"";
    if(shown!==task?.id){shown=task?.id??"";previousFrame=0;motionTime=0;
      if(!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) engine.triggerEmote("surprised");
      paint(0,false);}
  },tick(now){
    if(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches){paint(0,false);return false;}
    paint(previousFrame?Math.min(.05,(now-previousFrame)/1000):0);previousFrame=now;return true;
  }};
}

export function buildCompactAlarm(open: () => void) {
  const label=h("span",{class:"compact-alarm-label"});
  const time=h("span",{class:"compact-alarm-time"});
  const count=h("span",{class:"compact-alarm-count"});
  const el=h("button",{id:"compact-alarm",type:"button",hidden:true,
    onmousedown:(event:Event)=>event.stopPropagation(),onclick:(event:Event)=>{event.stopPropagation();open();}},
    svg(ICONS.alarm,15,{stroke:1.8}),label,time,count);
  return {el,sync(){
    const queue=pendingAlarms(),task=queue[0];
    el.hidden=State.mode!=="compact"||!task;
    el.style.right=State.otherTasks.length?"54px":"12px";
    label.textContent=t("Alarm");time.textContent=task?alarmTime(task):"";count.textContent=queue.length>1?`+${queue.length-1}`:"";
    el.title=task?`${t("Alarm")} · ${task.title} · ${alarmTime(task)}`:"";
    el.setAttribute("aria-label",el.title);
  }};
}
