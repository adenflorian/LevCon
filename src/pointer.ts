import net from "node:net";
import type { DialAction, KeyAction } from "@elgato/streamdeck";

type Control = KeyAction | DialAction;
type Target = {
    action: Control;
    press: () => Promise<unknown>;
    turn?: (ticks: number) => Promise<unknown>;
    image?: string;
    last?: string;
};
type Sample = {
    type: string; deck: string; context?: string; column: number; row: number;
    x: number; y: number; size: number; pitchY: number; insetX: number; insetY: number;
    dial: boolean; gap: boolean; ticks: number;
};
const targets = new Map<string, Target>();
let socket: net.Socket | undefined;
let hover: Sample | undefined;

export function connectPointer() {
    const pipe = net.connect(String.raw`\\.\pipe\MonitorSwitch.Deck.levcon`);
    let buffer = "";
    pipe.setEncoding("utf8");
    pipe.on("connect", () => { socket = pipe; publish(); });
    pipe.on("data", chunk => {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
            try { handle(JSON.parse(line)); } catch { pipe.destroy(); }
        }
    });
    pipe.on("error", () => {});
    pipe.on("close", () => {
        socket = undefined;
        hover = undefined;
        repaint();
        setTimeout(connectPointer, 2000);
    });
}

function publish() {
    const keys = Array.from(targets.values(), ({action}) => ({
        id: action.id, column: action.coordinates!.column,
        row: action.isDial() ? 2 : action.coordinates!.row, label: "Mixer",
    }));
    socket?.write(JSON.stringify({type:"keys", keys}) + "\n");
}

export function follow(action: Control, press: Target["press"], turn?: Target["turn"]) {
    if (!action.coordinates || action.device.size.columns !== 4 || action.device.size.rows !== 2) return;
    const target = {...targets.get(action.id), action, press, turn};
    targets.set(action.id, target);
    publish();
}

export function forget(id: string) {
    if (targets.delete(id)) publish();
}

export async function showImage(action: Control, image: string) {
    const target = targets.get(action.id);
    if (!target || action.isDial()) return action.setImage(image);
    target.image = image;
    await paint(target);
}

function handle(event: Sample) {
    if (event.type === "press" || event.type === "turn") {
        const t = event.context && targets.get(event.context);
        if (!t || !hover || hover.gap || hover.context !== event.context ||
            hover.deck !== event.deck || !matchesDevice(t.action, event.deck) ||
            t.action.isDial() !== event.dial || t.action.coordinates!.column !== event.column ||
            (!event.dial && t.action.coordinates!.row !== event.row)) return;
        const run = event.type === "press" ? t.press() : t.turn?.(event.ticks);
        void run?.catch(() => t.action.showAlert()).catch(() => {});
        return;
    }
    hover = event.type === "hover" ? event : undefined;
    repaint();
}

// The SDK may scope device IDs to the plugin. Only fall back when a single
// Plus is presenting mixer controls.
function matchesDevice(action: Control, deck: string) {
    return action.device.id === deck || Array.from(targets.values()).every(t => t.action.device.id === action.device.id);
}

function repaint() {
    for (const t of targets.values()) void paint(t).catch(() => { t.last = undefined; });
}

async function paint(t: Target) {
    const a = t.action;
    const p = hover && matchesDevice(a, hover.deck) ? hover : undefined;
    const cell = a.coordinates!;
    if (a.isDial()) {
        const x = p ? Math.round((p.column - cell.column + p.x / p.size) * 200) : 0;
        const y = p ? Math.round(p.y * 100 / p.pitchY) : 0;
        const arrow = p?.dial && x >= -24 && x <= 214 ? stripArrow(x, y) : "";
        if (arrow === t.last) return;
        t.last = arrow;
        await a.setFeedback({pointer:"data:image/svg+xml;utf8," + encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">${arrow}</svg>`)});
        return;
    }
    let image = t.image;
    if (!image) return;
    if (p && !p.dial) {
        const scale = 144 / (p.size - 2 * p.insetX);
        const x = Math.round(((p.column - cell.column) * p.size + p.x - p.insetX) * scale);
        const y = Math.round(((p.row - cell.row) * p.pitchY + p.y - p.insetY) * scale);
        if (x >= -50 && x <= 179 && y >= -66 && y <= 179) {
            const frame = p.context === a.id && !p.gap ?
                '<rect x="4" y="4" width="136" height="136" rx="16" fill="#52e29c" fill-opacity=".12" stroke="#52e29c" stroke-width="7"/>' : "";
            image = image.replace(/%3C%2Fsvg%3E/i, () => encodeURIComponent(frame + keyArrow(x,y) + "</svg>"));
        }
    }
    if (image === t.last) return;
    t.last = image;
    await a.setImage(image);
}


function stripArrow(x: number, y: number): string {
	return `<g transform="translate(${x} ${y})">
		<circle r="13" fill="#52e29c" fill-opacity=".38" stroke="#a8ffdc" stroke-width="2"/>
		<path d="M0 0L21 17L12 18L18 29L12 32L6 20L0 26Z" fill="white" stroke="#07131e" stroke-width="2" stroke-linejoin="round"/>
	</g>`;
}

function keyArrow(x: number, y: number): string {
    return '<g transform="translate(' + x + ' ' + y + ') scale(1.45)">' +
        '<circle r="23" fill="#52e29c" fill-opacity=".24" stroke="#a8ffdc" stroke-width="2"/>' +
        '<path d="M0 0L28 23L16 24L24 39L16 43L8 27L0 35Z" fill="white" stroke="#07131e" stroke-width="3" stroke-linejoin="round"/></g>';
}
