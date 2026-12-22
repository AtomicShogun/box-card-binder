/* The page behind a shared card link: the card in 3D, its build photos and details. */
(async () => {
  const el = (t, p = {}, ...k) => { const e = document.createElement(t); Object.assign(e, p); e.append(...k); return e; };
  let c, gone = false; try { const r = await fetch('card.json', { cache: 'no-cache' }); gone = r.status === 404; if (!r.ok) throw 0; c = await r.json(); }
  catch { document.body.append(el('p', { className: 'gone', textContent: gone ? 'This card has been taken down.' : 'This card could not be loaded. Try refreshing the page.' })); return; }
  const safe = f => /^[\w-]+(\.(jpg|png|webp)|\?v=\d+)$/.test(f) ? f : '', still = matchMedia('(prefers-reduced-motion:reduce)').matches, clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const face = (inner, back) => { const f = el('div', { className: 'face' + (back ? ' back' : '') }, inner); if (c.finish === 'holo') f.append(el('u', { className: 'holo' })); f.append(el('u', { className: 'glare' }), el('u', { className: 'shade' })); return f; };
  const card = el('div', { id: 'card' }); for (let i = 0; i < 7; i++) { const p = el('div', { className: 'ply' }); p.style.transform = `translateZ(${i - 3}px)`; card.append(p); }
  const lines = [c.meta, c.series, c.done && 'Finished ' + c.done].filter(Boolean);
  card.append(face(el('img', { src: safe(c.front), alt: c.name, draggable: false })), face(c.back ? el('img', { src: safe(c.back), alt: 'Back of the card', draggable: false }) : el('div', { className: 'kb' }, el('h2', { textContent: c.name }), ...lines.map(t => el('p', { textContent: t }))), true));
  const view = el('div', { id: 'view', tabIndex: 0 }, card); view.setAttribute('aria-label', 'Card in 3D. Arrow keys turn it, F flips it, plus and minus zoom.');
  const flipB = el('button', { textContent: 'Flip' }), resetB = el('button', { textContent: 'Reset' }), out = el('button', { textContent: '−' }), inn = el('button', { textContent: '+' }); out.setAttribute('aria-label', 'Zoom out'); inn.setAttribute('aria-label', 'Zoom in');
  const stage = el('div', { className: 'stage' }, view, el('div', { className: 'tools' }, flipB, out, inn, resetB));
  const info = el('main', {}, el('h1', { textContent: c.name })); if (c.meta) info.append(el('span', { className: 'tag', textContent: c.meta })); for (const t of lines.slice(c.meta ? 1 : 0)) info.append(el('p', { textContent: t }));
  if (c.notes) info.append(el('p', { className: 'notes', textContent: c.notes }));
  if (/^https:\/\/\S+$/.test(c.link)) info.append(el('a', { className: 'btn', href: c.link, target: '_blank', rel: 'noopener', textContent: 'View instructions' }));
  const pics = (c.photos || []).map(safe).filter(Boolean);
  if (pics.length) { const big = el('dialog', { className: 'big' }), im = el('img', { alt: '' }); big.append(im); big.onclick = () => big.close(); info.append(el('h2', { textContent: pics.length > 1 ? 'Build photos' : 'Build photo' }), el('div', { className: 'pics' }, ...pics.map((p, i) => { const b = el('button', { onclick() { im.src = p; im.alt = `Finished build, photo ${i + 1}`; big.showModal(); } }, el('img', { src: p, alt: `Finished build, photo ${i + 1}`, loading: 'lazy' })); return b; })), big); }
  info.append(el('footer', {}, el('span', { textContent: 'From ' + (c.binder || 'a box card binder') + '. ' }), el('a', { href: /^https:\/\/[^\s]+$/.test(c.home) ? c.home : '../../', textContent: 'Make your own binder' })));
  document.body.append(stage, info);

  const S = { s: 1, p: 0, w: 0 }; let aim = still ? null : { s: 1, p: 6, w: -16 }, vel = { p: 0, w: 0 }, raf = 0; if (!still) { S.w = -140; S.s = .7; }
  const size = () => { const W = view.clientWidth, H = view.clientHeight - 64, r = c.land ? 88 / 63 : 63 / 88, w = Math.min(W * .78, H * .86 * r), q = clamp(+c.corner || 0, 0, .15) * 100, z = q * 63 / 88; card.style.width = w + 'px'; card.style.height = w / r + 'px'; card.style.margin = `${-w / r / 2}px 0 0 ${-w / 2}px`; card.style.setProperty('--cr', c.land ? `${z}% / ${q}%` : `${q}% / ${z}%`); };
  const draw = () => { const r = Math.PI / 180, f = Math.abs(Math.cos(S.w * r) * Math.cos(S.p * r)); card.style.transform = `scale3d(${S.s},${S.s},${S.s}) rotateX(${S.p}deg) rotateY(${S.w}deg)`; card.style.setProperty('--gx', 50 - Math.sin(S.w * r) * 130 + '%'); card.style.setProperty('--gy', 12 + Math.sin(S.p * r) * 130 + '%'); card.style.setProperty('--gl', clamp((c.finish === 'matte' ? .1 : .34) * (.35 + (1 - f) * 1.5), 0, .75)); card.style.setProperty('--sh', (1 - f) * .5); card.style.setProperty('--ho', .16 + (1 - f) * .35); };
  const tick = () => { raf = 0; let go = false; if (aim) { for (const k in aim) { const d = aim[k] - S[k]; S[k] += d * (still ? 1 : .12); if (Math.abs(d) > (k === 's' ? .002 : .1)) go = true; } if (!go) { Object.assign(S, aim); aim = null; } } else if (!P.size) { S.w += vel.w; S.p = clamp(S.p + vel.p, -85, 85); vel.w *= .95; vel.p *= .95; go = !still && Math.hypot(vel.w, vel.p) > .04; } draw(); if (go) kick(); };
  const kick = () => { raf = raf || requestAnimationFrame(tick); }, P = new Map(); let pin = 0, last = 0;
  const gap = () => { const [a, b] = [...P.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]) || 1; }, zoom = f => { aim = { ...S, ...aim, s: clamp((aim?.s ?? S.s) * f, .4, 4) }; kick(); };
  view.onpointerdown = e => { view.setPointerCapture(e.pointerId); aim = null; vel = { p: 0, w: 0 }; P.set(e.pointerId, [e.clientX, e.clientY]); if (P.size === 2) pin = gap(); };
  view.onpointermove = e => { const o = P.get(e.pointerId); if (!o) return; const x = e.clientX - o[0], y = e.clientY - o[1]; P.set(e.pointerId, [e.clientX, e.clientY]); if (P.size === 2) { const g = gap(); S.s = clamp(S.s * g / pin, .4, 4); pin = g; } else if (P.size === 1) { vel = { w: x * .45, p: -y * .45 }; S.w += vel.w; S.p = clamp(S.p + vel.p, -85, 85); last = performance.now(); } kick(); };
  view.onpointerup = view.onpointercancel = e => { if (P.delete(e.pointerId)) { if (performance.now() - last > 90) vel = { p: 0, w: 0 }; kick(); } };
  view.addEventListener('wheel', e => { e.preventDefault(); aim = null; S.s = clamp(S.s * Math.exp(-e.deltaY * .0015), .4, 4); kick(); }, { passive: false });
  const flip = () => { aim = { ...S, p: 0, w: (Math.round((aim?.w ?? S.w) / 180) + 1) * 180 }; kick(); }, reset = () => { aim = { s: 1, p: 0, w: Math.round(S.w / 360) * 360 }; kick(); };
  flipB.onclick = flip; resetB.onclick = reset; out.onclick = () => zoom(1 / 1.35); inn.onclick = () => zoom(1.35);
  view.onkeydown = e => { const m = { ArrowLeft: ['w', -20], ArrowRight: ['w', 20], ArrowUp: ['p', 20], ArrowDown: ['p', -20] }[e.key]; if (m) { e.preventDefault(); const b = { ...S, ...aim }; b[m[0]] += m[1]; b.p = clamp(b.p, -85, 85); aim = b; kick(); } else if (e.key === 'f') flip(); else if (e.key === '+' || e.key === '=') zoom(1.35); else if (e.key === '-') zoom(1 / 1.35); };
  new ResizeObserver(() => { size(); draw(); }).observe(view); size(); kick();
})();
