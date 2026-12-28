// SPDX-License-Identifier: MPL-2.0
import { locale } from "./ui.js";

const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

export function sizeLabel(size) {
  let unit = 0;
  while (size >= 1024 && unit < 4) { size /= 1024; unit++; }
  return number.format(size) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}
