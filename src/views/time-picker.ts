import { h, svg } from "./dom";
import { ICONS } from "./icons";
import { minutesOf } from "../core/todos";
import { tl } from "../i18n/i18n";

/** An in-card clock: the popup never escapes the small transparent island. */
export function buildTimePicker() {
  let value = "";
  let hour = 0;
  let minute = 0;
  const display = h("span", { text: "--:--" });
  const preview = h("strong", { class: "tk-clock-preview", "aria-live": "polite", title: tl("Use 24-hour time, e.g. 19:45.") });
  const trigger = h("button", { class: "tk-input tk-time-trigger", type: "button",
    "aria-label": tl("Reminder time"), "aria-haspopup": "dialog", "aria-expanded": "false" },
    svg(ICONS.timer, 14), display);
  const hours = h("div", { class: "tk-clock-wheel", role: "listbox", tabindex: 0, "aria-label": tl("Hours") });
  const minutes = h("div", { class: "tk-clock-wheel", role: "listbox", tabindex: 0, "aria-label": tl("Minutes") });
  const popup = h("div", { class: "tk-clock-popup", role: "dialog", "aria-label": tl("Reminder time"), hidden: true },
    h("div", { class: "tk-clock-heading" }, h("span", { text: tl("Reminder time") }), preview),
    h("div", { class: "tk-clock-columns" },
      h("div", { class: "tk-clock-column" }, h("span", { text: tl("Hours") }), hours),
      h("span", { class: "tk-clock-colon", text: ":", "aria-hidden": "true" }),
      h("div", { class: "tk-clock-column" }, h("span", { text: tl("Minutes") }), minutes)),
    h("div", { class: "tk-clock-actions" },
      h("button", { class: "tk-btn", type: "button", text: tl("None"), onclick: () => commit("") }),
      h("div", { class: "grow" }),
      h("button", { class: "tk-btn", type: "button", text: tl("Cancel"), onclick: () => close(true) }),
      h("button", { class: "tk-btn primary", type: "button", text: tl("OK"), onclick: () => commit(format()) })));
  const el = h("div", { class: "tk-time-picker" }, trigger, popup);
  const pad = (n: number) => String(n).padStart(2, "0");
  const format = () => `${pad(hour)}:${pad(minute)}`;
  const hourButtons = Array.from({ length: 24 }, (_, n) => option(n, true));
  const minuteButtons = Array.from({ length: 60 }, (_, n) => option(n, false));
  hours.append(...hourButtons);
  minutes.append(...minuteButtons);

  function option(n: number, isHour: boolean) {
    return h("button", { class: "tk-clock-option", type: "button", role: "option", tabindex: -1,
      text: pad(n), onclick: () => { if (isHour) hour = n; else minute = n; sync(); } });
  }
  function sync() {
    preview.textContent = format();
    for (const [buttons, selected] of [[hourButtons, hour], [minuteButtons, minute]] as const) {
      buttons.forEach((button, n) => {
        button.classList.toggle("selected", n === selected);
        button.setAttribute("aria-selected", String(n === selected));
      });
    }
  }
  function close(focus = false) {
    popup.hidden = true;
    el.classList.remove("open");
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus();
  }
  function commit(time: string) {
    setValue(time);
    close(true);
  }
  function setValue(time: string) {
    value = minutesOf(time) == null ? "" : time;
    display.textContent = value || "--:--";
  }
  function open() {
    const now = new Date();
    const at = minutesOf(value) ?? now.getHours() * 60 + now.getMinutes();
    hour = Math.floor(at / 60);
    minute = at % 60;
    sync();
    popup.hidden = false;
    el.classList.add("open");
    trigger.setAttribute("aria-expanded", "true");
    for (const [wheel, button] of [[hours, hourButtons[hour]], [minutes, minuteButtons[minute]]]) {
      wheel.scrollTop = button.offsetTop - (wheel.clientHeight - button.offsetHeight) / 2;
    }
    hours.focus();
  }
  function navigate(event: KeyboardEvent, isHour: boolean) {
    const size = isHour ? 24 : 60;
    const current = isHour ? hour : minute;
    const step = ({ ArrowUp: -1, ArrowDown: 1, PageUp: -5, PageDown: 5 } as Record<string, number>)[event.key];
    const next = event.key === "Home" ? 0 : event.key === "End" ? size - 1
      : step == null ? null : (current + step + size) % size;
    if (next == null) return;
    event.preventDefault(); event.stopPropagation();
    if (isHour) hour = next; else minute = next;
    sync();
    const wheel = isHour ? hours : minutes;
    const button = (isHour ? hourButtons : minuteButtons)[next];
    wheel.scrollTop = button.offsetTop - (wheel.clientHeight - button.offsetHeight) / 2;
  }
  trigger.addEventListener("click", open);
  hours.addEventListener("keydown", event => navigate(event, true));
  minutes.addEventListener("keydown", event => navigate(event, false));
  el.addEventListener("keydown", event => {
    if (event.key === "Escape" && !popup.hidden) {
      event.preventDefault(); close(true);
    }
    event.stopPropagation(); // These keys belong to the editor, not island shortcuts.
  });
  return { el, get value() { return value; }, setValue, close, focus: () => trigger.focus() };
}
