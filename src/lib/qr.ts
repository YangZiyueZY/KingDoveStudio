import qrcode from 'qrcode-generator';

/** 生成可在页面内直接插入的二维码 SVG。 */
export function renderQrSvg(text: string, options: { cellSize?: number; margin?: number } = {}): string {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: options.cellSize ?? 7, margin: options.margin ?? 2, scalable: true });
}
