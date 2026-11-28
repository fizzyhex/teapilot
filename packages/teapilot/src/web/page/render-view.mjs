import canvas from '@napi-rs/canvas';

const { createCanvas, loadImage } = canvas;

function pointer(context, point, scale = 1) {
  if (!point) return;
  const x = point.x * scale, y = point.y * scale;
  context.beginPath();
  context.arc(x, y, 9, 0, 2 * Math.PI);
  context.lineWidth = 5;
  context.strokeStyle = '#15151b';
  context.stroke();
  context.lineWidth = 2;
  context.strokeStyle = '#ffda54';
  context.stroke();
  context.fillStyle = '#ffda54';
  context.fillRect(x - 1, y - 1, 2, 2);
}

function labelledFrames(images, frames, columns, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(...images.flatMap(image => [image.width, image.height])));
  const width = Math.ceil(Math.max(...images.map(image => image.width)) * scale);
  const height = Math.ceil(Math.max(...images.map(image => image.height)) * scale);
  const labelHeight = 24;
  const output = createCanvas(columns * width, Math.ceil(images.length / columns) * (height + labelHeight));
  const context = output.getContext('2d');
  context.fillStyle = '#202028';
  context.fillRect(0, 0, output.width, output.height);
  context.font = '14px sans-serif';
  images.forEach((image, index) => {
    const x = index % columns * width, y = Math.floor(index / columns) * (height + labelHeight);
    const frame = frames[index];
    context.fillStyle = '#ffffff';
    context.fillText(frame.label, x + 8, y + 17);
    context.save();
    context.translate(x, y + labelHeight);
    context.beginPath();
    context.rect(0, 0, image.width * scale, image.height * scale);
    context.clip();
    context.drawImage(image, 0, 0, image.width * scale, image.height * scale);
    pointer(context, frame.pointer, scale);
    context.restore();
  });
  return output;
}

/** Compare raw pixels so pointer markers never count as changes. */
export function compareScreens(before, after, scale = 1) {
  const { width, height } = after;
  if (before.width !== width || before.height !== height) {
    const size = image => `${Math.round(image.width / scale)}×${Math.round(image.height / scale)}`;
    return { changed: 1, resized: { from: size(before), to: size(after) } };
  }
  const output = createCanvas(width, height), context = output.getContext('2d');
  context.drawImage(before, 0, 0);
  const a = context.getImageData(0, 0, width, height).data;
  context.clearRect(0, 0, width, height);
  context.drawImage(after, 0, 0);
  const current = context.getImageData(0, 0, width, height);
  const b = current.data;
  let count = 0, left = width, top = height, right = -1, bottom = -1;
  for (let index = 0, pixel = 0; index < b.length; index += 4, pixel++) {
    const change = Math.abs(a[index] - b[index]) + Math.abs(a[index + 1] - b[index + 1]) + Math.abs(a[index + 2] - b[index + 2]);
    if (change > 48) {
      count++;
      const x = pixel % width, y = Math.floor(pixel / width);
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
      b[index] = 230; b[index + 1] = 30; b[index + 2] = 60; b[index + 3] = 255;
    } else {
      const grey = Math.round((b[index] * 0.3 + b[index + 1] * 0.59 + b[index + 2] * 0.11) * 0.35 + 255 * 0.65);
      b[index] = b[index + 1] = b[index + 2] = grey;
    }
  }
  context.putImageData(current, 0, 0);
  const css = value => Math.round(value / scale);
  const box = count ? { x: css(left), y: css(top), width: css(right - left + 1), height: css(bottom - top + 1) } : undefined;
  return { changed: count / (width * height), box, canvas: output };
}

export async function renderView(mode, frames) {
  if (mode === 'default' && !frames[0].pointer) return { png: frames[0].png };
  const images = await Promise.all(frames.map(frame => loadImage(frame.png)));
  if (mode === 'before_vs_after' || mode === 'contact-sheet') {
    const contact = mode === 'contact-sheet';
    return { png: await labelledFrames(images, frames, contact ? 3 : 2, contact ? 560 : 1000).encode('png') };
  }
  const after = images.at(-1), frame = frames.at(-1);
  const diff = mode === 'diff' ? compareScreens(images[0], after) : undefined;
  if (diff?.resized) return { png: await labelledFrames(images, frames, 2, 1000).encode('png'), resized: diff.resized };
  const output = diff?.canvas ?? createCanvas(after.width, after.height);
  const context = output.getContext('2d');
  if (!diff) context.drawImage(after, 0, 0);
  pointer(context, frame.pointer);
  return { png: await output.encode('png'), changed: diff?.changed };
}
