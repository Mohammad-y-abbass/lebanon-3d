// On-screen commands, each a button with its key: places to fly to and the map (top left), and the flight
// controls (bottom right; the hold-down ones work by holding the button too). Hidden behind one Controls
// button (or H) until opened.

const CSS = `
.cmds { position: fixed; z-index: 20; display: flex; gap: 6px; font: 12px system-ui, sans-serif; color: #fff; user-select: none; }
.cmds.hidden, .cmds .hidden { display: none !important; }
.cmds button { display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px 5px 5px; border: 0; border-radius: 9px;
  background: rgba(10, 14, 20, .58); color: #fff; font: inherit; cursor: pointer; white-space: nowrap; backdrop-filter: blur(4px); }
.cmds button:hover { background: rgba(30, 36, 44, .75); }
.cmds button.on, .cmds button:active { background: rgba(240, 180, 65, .55); }
.cmds kbd { min-width: 20px; padding: 1px 5px; border-radius: 5px; background: rgba(255, 255, 255, .16);
  box-shadow: inset 0 -1px 0 rgba(0, 0, 0, .35); font: 600 11px system-ui, sans-serif; text-align: center; }
.cmds .group { display: flex; align-items: center; gap: 3px; padding: 2px 2px 2px 9px; border-radius: 11px; background: rgba(10, 14, 20, .45); }
.cmds .group > span { opacity: .75; margin-right: 3px; }
.cmds .group button { padding: 3px; background: rgba(255, 255, 255, .08); }
.cmds-places { left: 12px; top: 12px; flex-direction: column; align-items: flex-start; }
.cmds-places .row { display: flex; gap: 5px; }
.cmds .off { opacity: .6; }
.cmds-places .grid { display: grid; grid-template-columns: repeat(2, auto); gap: 5px; }
.cmds-flight { right: 12px; bottom: 30px; flex-direction: column; align-items: stretch; gap: 4px; }
.cmds-flight .group { justify-content: flex-end; }
.cmds-flight .group > span { margin-right: auto; padding-right: 10px; }
`;

const btn = (key, label, title = '') => {
  const b = document.createElement('button');
  b.innerHTML = `${key ? `<kbd>${key}</kbd>` : ''}${label ? `<span>${label}</span>` : ''}`;
  if (title) b.title = title;
  b.addEventListener('mouseup', () => b.blur()); // keep the keyboard on the flight controls
  return b;
};

/**
 * places: [[id, label]] in key order (keys 1-9); fly(id), nextRunway(), toggleMap();
 * plane: Plane (src/plane.js): press(code) for one-shot keys, keys (Set of held key codes).
 */
export function createControls({ places, fly, nextRunway, toggleMap, plane }) {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const top = document.createElement('div');
  top.className = 'cmds cmds-places';
  const grid = document.createElement('div');
  grid.className = 'grid';
  places.forEach(([id, label], i) => {
    const b = btn(i < 9 ? String(i + 1) : '', label, `Fly to ${label}`);
    b.onclick = () => fly(id);
    grid.append(b);
  });
  const rwy = btn('0', 'Next runway', 'Start on the next runway, engine idling');
  rwy.onclick = nextRunway;
  const map = btn('M', 'Map');
  map.onclick = toggleMap;
  const hide = btn('H', 'Controls', 'Show or hide the controls');
  grid.append(rwy, map);
  // sound on / off (N) stays next to the Controls button
  const mute = btn('N', 'Sound', 'Sound on or off');
  mute.onclick = () => plane.audio.toggleMute();
  plane.audio.onMute((m) => { mute.querySelector('span').textContent = m ? 'Muted' : 'Sound'; mute.classList.toggle('off', m); });
  const row = document.createElement('div'); row.className = 'row';
  row.append(hide, mute);
  top.append(row, grid);

  const bottom = document.createElement('div');
  bottom.className = 'cmds cmds-flight';
  // held while the button is down, like the key
  const hold = (b, code) => {
    const up = () => plane.keys.delete(code);
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); plane.keys.add(code); });
    b.addEventListener('pointerup', up); b.addEventListener('pointerleave', up); b.addEventListener('pointercancel', up);
  };
  const group = (label, keys) => {
    const g = document.createElement('div');
    g.className = 'group';
    g.append(Object.assign(document.createElement('span'), { textContent: label }));
    for (const [key, code, mode, title] of keys) {
      const b = btn(key, '', title);
      if (mode === 'hold') hold(b, code); else b.onclick = () => plane.press(code);
      g.append(b);
    }
    return g;
  };
  bottom.append(
    group('Pitch', [['↑', 'ArrowUp', 'hold', 'Nose down'], ['↓', 'ArrowDown', 'hold', 'Nose up']]),
    group('Roll', [['←', 'ArrowLeft', 'hold', 'Roll left'], ['→', 'ArrowRight', 'hold', 'Roll right']]),
    group('Rudder', [['Q', 'KeyQ', 'hold', 'Yaw left'], ['E', 'KeyE', 'hold', 'Yaw right']]),
    group('Throttle', [['Shift', 'ShiftLeft', 'hold', 'More power'], ['Ctrl', 'ControlLeft', 'hold', 'Less power']]),
    group('Flaps', [['F', 'KeyF', 'press', 'Flaps down a step'], ['V', 'KeyV', 'press', 'Flaps up a step']]),
    group('Brake', [['B', 'KeyB', 'hold', 'Wheel brakes']]),
    group('Camera', [['C', 'KeyC', 'press', 'Chase or cockpit view (hold the right mouse button and drag to look around)']]),
    group('Restart', [['R', 'KeyR', 'press', 'Back to the start of this flight']]),
  );
  document.body.append(top, bottom);

  // the H button itself stays, to bring them back
  const toggle = (show = grid.classList.contains('hidden')) => {
    grid.classList.toggle('hidden', !show);
    bottom.classList.toggle('hidden', !show);
    hide.classList.toggle('on', show);
  };
  toggle(false); // closed until asked for: they cover a lot of the view
  hide.onclick = () => toggle();
  addEventListener('keydown', (e) => { if (e.code === 'KeyH' && !e.repeat) toggle(); });
  return { top, bottom };
}
