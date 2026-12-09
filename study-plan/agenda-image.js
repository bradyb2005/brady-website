// Draws one day's agenda as a PNG, for sending in Messages.
// Everything here is synchronous on purpose: iPhone Safari only allows navigator.share()
// right after a tap, so the image has to be ready without awaiting anything.

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif';
const C = { bg: '#f4f4f1', card: '#ffffff', line: '#e3e3e0', text: '#1b1b1b', muted: '#6b6b6b', life: '#b9b9be', check: '#3a8566' };
const W = 900, SCALE = 2, PAD = 44;

function wrap(ctx, text, firstMax, max) {
  const lines = [];
  let line = '', limit = firstMax;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > limit) {
      lines.push(line);
      line = word;
      limit = max;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

// day: { title, subtitle, exams: [{ text, color }], items: [{ time, title, detail, badge, color, done, life }], footer }
function paint(ctx, day, draw) {
  const fill = (color, fn) => { if (draw) { ctx.fillStyle = color; fn(); } };
  let y = PAD;

  ctx.textBaseline = 'top';
  ctx.font = `700 40px ${FONT}`;
  fill(C.text, () => ctx.fillText(day.title, PAD, y));
  y += 50;
  ctx.font = `500 22px ${FONT}`;
  fill(C.muted, () => ctx.fillText(day.subtitle, PAD, y));
  y += 42;

  // Exam pills
  if (day.exams.length) {
    let x = PAD;
    ctx.font = `700 19px ${FONT}`;
    for (const e of day.exams) {
      const w = ctx.measureText(e.text).width + 28;
      if (x + w > W - PAD && x > PAD) { x = PAD; y += 48; }
      fill(e.color, () => { ctx.beginPath(); ctx.roundRect(x, y, w, 38, 10); ctx.fill(); });
      fill('#fff', () => ctx.fillText(e.text, x + 14, y + 9));
      x += w + 10;
    }
    y += 54;
  }

  if (!day.items.length) {
    ctx.font = `400 22px ${FONT}`;
    fill(C.muted, () => ctx.fillText('Nothing scheduled.', PAD, y + 10));
    y += 50;
  }

  // Rows
  const left = PAD + 20, timeX = left + 40, stripeX = timeX + 200, contentX = stripeX + 22;
  const contentW = W - PAD - 20 - contentX;
  for (const it of day.items) {
    ctx.font = `700 15px ${FONT}`;
    const badgeW = it.badge ? ctx.measureText(it.badge).width + 16 : 0;
    ctx.font = `600 22px ${FONT}`;
    const titleLines = wrap(ctx, it.title, contentW - (badgeW ? badgeW + 10 : 0), contentW);
    ctx.font = `400 18px ${FONT}`;
    const detailLines = it.detail ? wrap(ctx, it.detail, contentW, contentW) : [];
    const pad = it.life ? 14 : 18;
    const inner = Math.max(30, titleLines.length * 30 + (detailLines.length ? 6 + detailLines.length * 26 : 0));
    const h = inner + pad * 2;

    if (draw) {
      ctx.beginPath();
      ctx.roundRect(PAD, y, W - PAD * 2, h, 14);
      if (it.life) {
        ctx.setLineDash([6, 5]); ctx.strokeStyle = '#d4d4d0'; ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);
      } else {
        ctx.fillStyle = C.card; ctx.fill(); ctx.strokeStyle = C.line; ctx.lineWidth = 1.5; ctx.stroke();
      }
      // checkmark circle
      const cy = y + pad + 15;
      ctx.beginPath(); ctx.arc(left + 13, cy, 12, 0, Math.PI * 2);
      if (it.done) {
        ctx.fillStyle = C.check; ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.beginPath(); ctx.moveTo(left + 7, cy); ctx.lineTo(left + 11.5, cy + 4.5); ctx.lineTo(left + 19, cy - 4.5); ctx.stroke();
      } else {
        ctx.strokeStyle = '#c9c9c5'; ctx.lineWidth = 2; ctx.stroke();
      }
      // stripe
      ctx.fillStyle = it.color; ctx.beginPath(); ctx.roundRect(stripeX, y + pad, 6, inner, 3); ctx.fill();
    }

    const top = y + pad + 3;
    ctx.font = `600 19px ${FONT}`;
    fill(it.done ? C.muted : C.text, () => ctx.fillText(it.time, timeX, top + 2));

    let tx = contentX;
    if (it.badge) {
      ctx.font = `700 15px ${FONT}`;
      fill(it.color, () => { ctx.beginPath(); ctx.roundRect(tx, top + 1, badgeW, 24, 6); ctx.fill(); });
      fill('#fff', () => ctx.fillText(it.badge, tx + 8, top + 5));
      tx += badgeW + 10;
    }
    ctx.font = `600 22px ${FONT}`;
    titleLines.forEach((line, i) => {
      const lx = i ? contentX : tx, ly = top + i * 30;
      fill(it.done ? C.muted : C.text, () => ctx.fillText(line, lx, ly));
      if (it.done) fill(C.muted, () => ctx.fillRect(lx, ly + 13, ctx.measureText(line).width, 2));
    });
    ctx.font = `400 18px ${FONT}`;
    detailLines.forEach((line, i) => fill(C.muted, () => ctx.fillText(line, contentX, top + titleLines.length * 30 + 6 + i * 26)));

    y += h + 10;
  }

  y += 14;
  ctx.font = `400 16px ${FONT}`;
  for (const line of wrap(ctx, day.footer, W - PAD * 2, W - PAD * 2)) {
    fill(C.muted, () => ctx.fillText(line, PAD, y));
    y += 24;
  }
  return y + PAD - 10;
}

export function agendaImage(day) {
  const measure = document.createElement('canvas').getContext('2d');
  const H = Math.ceil(paint(measure, day, false));
  const canvas = document.createElement('canvas');
  canvas.width = W * SCALE;
  canvas.height = H * SCALE;
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);
  paint(ctx, day, true);

  const url = canvas.toDataURL('image/png');
  const bin = atob(url.split(',')[1]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'image/png' });
}
