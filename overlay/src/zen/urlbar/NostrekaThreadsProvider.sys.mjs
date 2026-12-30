// SPDX-License-Identifier: MPL-2.0

import { UrlbarProvider } from "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs";
import { UrlbarShared } from "chrome://browser/content/urlbar/UrlbarShared.mjs";
import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { actionViewTemplate, actionViewUpdate, makeActionResult } from "resource:///modules/ZenUBActionsProvider.sys.mjs";
import { canRecallThreads, recalledThreads } from "./Nostreka.sys.mjs";

// The address bar waits for the provider of titles before it shows anything. Messages are read on other
// computers, so their threads come from a provider of their own and join the list when they are ready.
export class NostrekaThreadsProvider extends UrlbarProvider {
  get name() {
    return "NostrekaThreadsProvider";
  }

  get type() {
    return UrlbarShared.PROVIDER_TYPE.PROFILE;
  }

  async isActive(context) {
    return canRecallThreads(context, BrowserWindowTracker.getTopWindow());
  }

  getPriority() {
    return 0;
  }

  async startQuery(context, addCallback) {
    const instance = this.queryInstance;
    const win = BrowserWindowTracker.getTopWindow();
    // Ask once the person stops typing, not for every letter.
    await new Promise(done => win.setTimeout(done, 250));
    if (instance !== this.queryInstance) return;
    const threads = await recalledThreads(context, win);
    if (instance !== this.queryInstance) return;
    for (const thread of threads) {
      addCallback(this, makeActionResult(win, thread, { query: context.searchString, suggestedIndex: -2 }));
    }
  }

  getViewUpdate(result) {
    return actionViewUpdate(result);
  }

  getViewTemplate() {
    return actionViewTemplate();
  }

  onEngagement(_context, controller, { result }) {
    const win = controller.browserWindow;
    win.gBrowser.selectedBrowser.focus();
    result.payload.zenCommand(win);
  }
}
