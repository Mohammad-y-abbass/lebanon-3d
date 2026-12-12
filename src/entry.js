// Entry point (index.html): Lebanon 3D is desktop-only. Phones and tablets get a short message and nothing
// else is loaded (no 3D, no tiles, no imagery); desktops start the app (src/lebanon.js).
import { LB_SHAPE } from './lebanonShape.js';

function isMobile() {
  const ua = navigator.userAgent;
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|Opera Mini|IEMobile/i.test(ua)) return true;
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return true; // iPad in desktop mode
  return matchMedia('(hover: none) and (pointer: coarse)').matches; // touch is the only input
}

if (isMobile()) {
  document.getElementById('loading')?.remove();
  document.body.style.cssText = 'margin:0;background:#0b0e12;color:#e8eaed;font:16px/1.5 system-ui,sans-serif';
  document.getElementById('app').innerHTML = `
    <div style="min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;padding:32px;box-sizing:border-box;text-align:center">
      <svg viewBox="-2 -2 ${LB_SHAPE.w + 4} ${LB_SHAPE.h + 4}" style="width:96px;height:auto" aria-hidden="true">
        <path d="${LB_SHAPE.path}" fill="#d9a531" stroke="#f3d38a" stroke-width="0.8" stroke-linejoin="round"/>
      </svg>
      <div style="font-size:20px;font-weight:600">Lebanon 3D is for desktop computers</div>
      <div style="max-width:340px;color:#aab1ba">Flying needs a keyboard and mouse, and the 3D country needs a computer's graphics. Open this page on a laptop or desktop.</div>
    </div>`;
} else {
  import('./lebanon.js');
}
