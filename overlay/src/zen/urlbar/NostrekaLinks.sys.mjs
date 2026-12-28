// SPDX-License-Identifier: MPL-2.0

// Another program can leave a prompt here with `nostreka "nostreka://new?prompt=…&computer=this"`. It becomes a draft
// that the person sends. The phone app opens the same address and ignores `computer`.

const address = /^nostreka:\/\/new\/?\?/i;
export const maxPrompt = 8000;

// A model reads characters that the person reviewing the draft can't see. The list comes from T3 Code's prompt links.
const hidden = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0D\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;
// This one also joins emoji, where it is visible.
const joiner = /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

function read(link) {
  const query = new URLSearchParams(link.replace(address, ""));
  const prompt = (query.get("prompt") ?? "").replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(hidden, "").replace(joiner, "").trim();
  return { prompt, here: query.get("computer") === "this" };
}

const waiting = [];
let open;

// Whether an open window takes the links. A browser that is only starting keeps them for its first window.
export function takePromptLinks(command) {
  let found = false;
  for (let i = 0; i < command.length; i++) {
    if (!address.test(command.getArgument(i))) continue;
    waiting.push(read(command.getArgument(i)));
    command.removeArguments(i, i);
    i--;
    found = true;
  }
  return found && !!open?.(waiting);
}

export function acceptPromptLinks(handler) {
  open = handler;
  open(waiting);
}

export function retryPromptLinks() {
  open?.(waiting);
}
