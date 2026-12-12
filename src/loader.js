import { LB_SHAPE } from './lebanonShape.js';

// Full-screen loading cover: a blank dark screen while the world or a newly reached area loads, with the
// outline of Lebanon as the loading icon. A light runs round the border and the country fills from the south
// as loading progresses. Takes over the page's #loading element (index.html).

const CSS = `
#loading { position: fixed; inset: 0; z-index: 50; display: grid; place-items: center; background: #0b0e12;
  transition: opacity .45s ease; font: 13px system-ui, sans-serif; color: #c9ced4; }
#loading.gone { opacity: 0; pointer-events: none; }
#loading .lb { display: flex; flex-direction: column; align-items: center; gap: 14px; }
#loading svg { height: min(34vh, 260px); overflow: visible; filter: drop-shadow(0 0 18px rgba(240, 180, 65, .18)); }
#loading .base { fill: rgba(255, 255, 255, .05); stroke: rgba(255, 255, 255, .22); stroke-width: .5; }
#loading .fill { fill: #f0b441; opacity: .85; }
#loading .run { fill: none; stroke: #ffd98a; stroke-width: 1.1; stroke-linecap: round; stroke-dasharray: 14 86;
  animation: lb-run 2.2s linear infinite; }
#loading .glow { animation: lb-breathe 2.2s ease-in-out infinite; transform-origin: 50% 50%; transform-box: fill-box; }
#loading .pct { font-variant-numeric: tabular-nums; letter-spacing: .08em; opacity: .7; min-height: 1.2em; }
#loading.error .pct { color: #ff8a80; opacity: 1; letter-spacing: 0; }
@keyframes lb-run { to { stroke-dashoffset: -100; } }
@keyframes lb-breathe { 50% { transform: scale(1.025); } }
`;

export class Loader {
  constructor() {
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    this.el = document.getElementById('loading') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'loading' }));
    const { w, h, path } = LB_SHAPE;
    this.el.innerHTML = `<div class="lb">
      <svg viewBox="-2 -2 ${w + 4} ${h + 4}" role="img" aria-label="Loading">
        <defs><clipPath id="lb-clip"><rect class="level" x="-2" width="${w + 4}" y="${h + 2}" height="0"/></clipPath></defs>
        <g class="glow">
          <path class="base" d="${path}"/>
          <path class="fill" d="${path}" clip-path="url(#lb-clip)"/>
          <path class="run" d="${path}" pathLength="100"/>
        </g>
      </svg>
      <div class="pct"></div></div>`;
    this.level = this.el.querySelector('.level');
    this.pct = this.el.querySelector('.pct');
    this.h = h;
  }

  show() { this.el.classList.remove('gone', 'error'); this.progress(0); }
  hide() { this.el.classList.add('gone'); }
  get visible() { return !this.el.classList.contains('gone'); }

  /** 0..1, or null while it isn't known (the country stays empty, only the light runs). */
  progress(p) {
    const f = p == null ? 0 : Math.min(1, Math.max(0, p));
    this.level.setAttribute('y', String(this.h + 2 - (this.h + 4) * f));
    this.level.setAttribute('height', String((this.h + 4) * f));
    this.pct.textContent = p == null ? '' : `${Math.round(f * 100)}%`;
  }

  error(msg) { this.el.classList.remove('gone'); this.el.classList.add('error'); this.pct.textContent = msg; }
}
