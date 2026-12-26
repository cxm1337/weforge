import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { unzipSync } from "fflate";
import { test } from "node:test";
import { chromium } from "playwright-core";

const port = String(Number(process.env.DEMO_PORT ?? "5196"));
const origin = "http://127.0.0.1:" + port;

async function startDemo(t) {
  assert.ok(
    existsSync(new URL("../apps/web/dist/index.html", import.meta.url)),
    "Run npm run build before the browser test.",
  );
  const demo = fork(new URL("./demo.mjs", import.meta.url), {
    env: { ...process.env, DEMO_PORT: port },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    windowsHide: true,
  });
  const exited = once(demo, "exit");
  t.after(async () => {
    if (demo.connected) demo.send("close");
    const [code, signal] = await exited;
    assert.equal(code, 0, "Demo stopped unexpectedly: " + (signal ?? code));
  });
  // Wait for this child to bind its own port. Connecting to an unrelated
  // instance already listening there could alter someone else's demo data.
  const [message] = await Promise.race([
    once(demo, "message", { signal: AbortSignal.timeout(60_000) }),
    exited.then(() => {
      throw new Error("Demo exited before startup");
    }),
  ]);
  assert.equal(message, "ready");
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
const connection = (page, state) =>
  page
    .locator(
      '.workspace-editor:not([hidden]) .editor-connection[data-state="' +
        state +
        '"]',
    )
    .waitFor();
const saved = (page) =>
  page
    .locator(".workspace-editor:not([hidden]) .editor-statusbar")
    .getByText("已保存", { exact: true })
    .waitFor();
const lines = (page) =>
  page.locator(".workspace-editor:not([hidden]) .editor-host .view-lines");

async function signIn(browser, login, errors) {
  const context = await browser.newContext({ locale: "zh-CN" });
  // Exercise the normal client and browsers without either static AbortSignal helper.
  if (login !== "Mia") {
    await context.addInitScript(() => {
      for (const name of ["any", "timeout"])
        Object.defineProperty(AbortSignal, name, { value: undefined });
    });
  }
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => errors.push(login + ": " + error.message));
  await page.goto(origin + "/login");
  await page.getByRole("button", { name: new RegExp(login) }).click();
  await page.locator(".account-login").filter({ hasText: login }).waitFor();
  return page;
}

async function append(page, text) {
  await lines(page).click({ position: { x: 10, y: 8 } });
  await page.keyboard.press("ControlOrMeta+End");
  // Insert as a single edit so the undo assertion is independent of typing speed.
  await page.keyboard.insertText(text);
}

// Keep the test document to one short ASCII line so the DOM shows all of
// Monaco's text, even when a presence decoration splits it into several spans.
async function expectText(page, ...expected) {
  await page.waitForFunction(
    (values) =>
      values.includes(
        document.querySelector(
          ".workspace-editor:not([hidden]) .editor-host .view-lines",
        )?.textContent,
      ),
    expected,
  );
}

test(
  "three demo accounts share a durable document with independent editing rights",
  { timeout: 180_000 },
  async (t) => {
    await startDemo(t);
    const edge =
      process.platform === "win32" && !existsSync(chromium.executablePath());
    const channel =
      process.env.WEFORGE_BROWSER_CHANNEL || (edge ? "msedge" : undefined);
    const browser = await chromium.launch({ channel });
    try {
      const errors = [];
      // Check the recovery link locally without visiting GitHub or granting access.
      const help = await browser.newPage({
        viewport: { width: 375, height: 812 },
      });
      await help.goto(origin + "/welcome?loginError=ORG_ACCESS");
      const settings = help
        .getByRole("alert")
        .getByRole("link", { name: "已授权的应用" });
      await settings.waitFor();
      assert.equal(
        await settings.getAttribute("href"),
        "https://github.com/settings/applications",
      );
      assert.equal(await settings.getAttribute("rel"), "noreferrer");
      assert.equal(help.url(), origin + "/welcome");
      assert.ok(
        await help.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      );
      await help.close();
      const [mia, leo, sam] = await Promise.all(
        ["Mia", "Leo", "Sam"].map((login) => signIn(browser, login, errors)),
      );
      await sam.setViewportSize({ width: 375, height: 812 });
      await sam.getByRole("link", { name: "服务状态" }).click();
      const time = sam.locator(".status-summary time");
      await time.waitFor();
      await sam.getByText("本地体验就绪", { exact: true }).waitFor();
      await sam.getByText("未启用", { exact: true }).waitFor();
      assert.match(await time.textContent(), /^\d{2}:\d{2}:\d{2}$/);
      const initialCheck = await time.getAttribute("datetime");
      await button(sam, "刷新状态").click();
      await sam.waitForFunction((before) => {
        const current = document.querySelector(".status-summary time");
        return current && current.dateTime !== before;
      }, initialCheck);
      assert.ok(
        await sam.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      );
      // Hold one real readiness request until the page cancels it. Simulate
      // returning to the tab since headless contexts can all remain visible.
      await sam.route("**/api/readyz", () => {}, { times: 1 });
      await button(sam, "刷新状态").click();
      await sam.getByText("检查中…", { exact: true }).waitFor();
      await sam.getByText("无法连接 API", { exact: true }).waitFor();
      await time.waitFor();
      await sam.bringToFront();
      await sam.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await sam.getByText("本地体验就绪", { exact: true }).waitFor();
      t.diagnostic(
        "Status timeout and foreground recovery verified without AbortSignal helpers.",
      );
      const search = mia.getByRole("searchbox", { name: "按名称搜索工作区" });
      await search.fill("no-match");
      await mia.getByText("没有匹配的工作区").waitFor();
      await button(mia, "清除筛选").click();
      const roles = mia.getByRole("group", { name: "按权限筛选" });
      await roles.getByRole("button", { name: /只读/ }).click();
      await mia.getByText("没有匹配的工作区").waitFor();
      await roles.getByRole("button", { name: /所有者/ }).click();
      await button(mia, "刷新列表").click();
      await mia.getByRole("link", { name: /一起写代码/ }).click();
      await button(mia, "新建文件").click();
      await mia.getByLabel("文件路径").fill("src/shared.txt");
      await button(mia, "创建").click();
      await mia
        .locator(
          '.workspace-editor:not([hidden]) .editor-filename [title="src/shared.txt"]',
        )
        .waitFor();
      await connection(mia, "online");
      const shared = new URL(mia.url());
      assert.ok(shared.searchParams.get("file"));
      await Promise.all(
        [leo, sam].map(async (page) => {
          await page.goto(shared.href);
          await connection(page, "online");
        }),
      );
      await mia
        .locator(".workspace-editor:not([hidden]) .editor-peers")
        .filter({ hasText: "Leo" })
        .waitFor();
      await leo
        .locator(".workspace-editor:not([hidden]) .editor-peers")
        .filter({ hasText: "Mia" })
        .waitFor();

      await append(mia, "Mia");
      await saved(mia);
      await expectText(leo, "Mia");
      await mia.keyboard.press("Shift+ArrowLeft");
      // Sam can have a caret too. Only Mia has a non-empty selection.
      const selection = leo
        .locator(
          ".workspace-editor:not([hidden]) .editor-host .yRemoteSelection",
        )
        .first();
      await selection.waitFor();
      const peerId = (await selection.getAttribute("class")).match(
        /yRemoteSelection-(\d+)/,
      )?.[1];
      assert.ok(peerId);
      const miaCursor = leo
        .locator(
          ".workspace-editor:not([hidden]) .editor-host .yRemoteSelectionHead-" +
            peerId,
        )
        .first();
      await miaCursor.waitFor();
      const miaTabs = mia.getByRole("group", { name: "打开的文件" });
      await button(miaTabs, "README.md").click();
      await miaCursor.waitFor({ state: "hidden" });
      await button(miaTabs, "src/shared.txt").click();
      await miaCursor.waitFor();
      t.diagnostic("Switching files hides and restores the remote cursor.");
      await append(leo, "Leo");
      await saved(leo);
      await expectText(mia, "MiaLeo");
      await lines(mia).click({ position: { x: 10, y: 8 } });
      await mia.keyboard.press("ControlOrMeta+z");
      await expectText(leo, "Leo");
      await saved(mia);
      await expectText(sam, "Leo");
      t.diagnostic("Login, remote cursor and per-user undo verified.");

      await sam
        .locator(".workspace-editor:not([hidden]) .editor-mode")
        .getByText("只读")
        .waitFor();
      assert.equal(await button(sam, "新建文件").count(), 0);
      assert.equal(await sam.locator(".file-actions").count(), 0);
      await append(sam, "forbidden");
      assert.equal(await lines(sam).textContent(), "Leo");
      const denied = await sam.request.post(
        origin + "/api/v1" + shared.pathname + "/files",
        {
          headers: { origin },
          data: { name: "forbidden.txt" },
        },
      );
      assert.equal(denied.status(), 403);

      const tabs = leo.getByRole("group", { name: "打开的文件" });
      const tab = (name) => button(tabs, name);
      const readme = leo.getByRole("link", { name: "README.md", exact: true });
      await readme.click();
      await connection(leo, "online");
      await tab("src/shared.txt").click();
      assert.equal(leo.url(), shared.href);
      await append(leo, "undoMe");
      await expectText(mia, "LeoundoMe");
      await saved(leo);
      await tab("README.md").click();
      await tab("src/shared.txt").click();
      await lines(leo).click({ position: { x: 10, y: 8 } });
      await leo.keyboard.press("ControlOrMeta+z");
      await expectText(mia, "Leo");
      await saved(leo);
      await leo.context().setOffline(true);
      await connection(leo, "offline");
      await mia
        .locator(".workspace-editor:not([hidden]) .editor-peers")
        .filter({ hasText: "Leo" })
        .waitFor({ state: "hidden" });
      await append(leo, "local");
      await leo
        .locator(
          '.workspace-editor:not([hidden]) .editor-statusbar [data-unsaved="true"]',
        )
        .waitFor();
      await expectText(leo, "Leolocal");
      assert.ok(await button(leo, "下载项目").isDisabled());
      const offlineFilter = leo.getByRole("searchbox", {
        name: "按文件名筛选",
      });
      await offlineFilter.fill("README");
      await leo.getByText("显示 1 / 3 个文件").waitFor();
      await leo
        .locator(".file-filter-current")
        .filter({ hasText: "src/shared.txt" })
        .waitFor();
      await offlineFilter.fill("no-such-file");
      await leo.getByText("没有匹配的文件").waitFor();
      assert.equal(
        await offlineFilter.getAttribute("aria-controls"),
        "workspace-file-list",
      );
      assert.equal(await leo.locator("#workspace-file-list").count(), 1);
      await button(leo, "清除筛选").click();
      assert.equal(await offlineFilter.inputValue(), "");
      assert.ok(
        await offlineFilter.evaluate(
          (input) => document.activeElement === input,
        ),
      );
      assert.equal(await leo.locator(".file-filter-current").count(), 0);
      await expectText(leo, "Leolocal");
      await leo.getByText("草稿已存本机", { exact: true }).waitFor();
      await readme.click();
      assert.notEqual(leo.url(), shared.href);
      assert.ok(await tab("关闭 src/shared.txt").isDisabled());
      assert.ok(await button(leo, "下载项目").isDisabled());
      await leo.goBack();
      assert.equal(leo.url(), shared.href);
      assert.equal(await tabs.locator(".editor-tab").count(), 2);
      await expectText(leo, "Leolocal");
      await append(mia, "cloud");
      await saved(mia);
      await expectText(sam, "Leocloud");

      const filter = mia.getByRole("searchbox", { name: "按文件名筛选" });
      await filter.fill(" SHARED ");
      await mia
        .locator(".file-links a")
        .getByText("src/shared.txt", { exact: true })
        .waitFor();
      assert.deepEqual(await mia.locator(".file-links a").allTextContents(), [
        "src/shared.txt",
      ]);
      await filter.press("Escape");
      await mia.getByRole("link", { name: "README.md", exact: true }).waitFor();
      const editor = await mia
        .locator(".workspace-editor:not([hidden]) .editor-host .monaco-editor")
        .elementHandle();
      await button(mia, "管理文件 src/shared.txt").click();
      await mia.getByLabel("文件路径").fill("docs/joint.txt");
      await button(mia, "保存").click();
      await mia
        .locator(
          '.workspace-editor:not([hidden]) .editor-filename [title="docs/joint.txt"]',
        )
        .waitFor();
      assert.equal(mia.url(), shared.href);
      assert.ok(await editor.evaluate((element) => element.isConnected));
      await sam
        .locator(
          '.workspace-editor:not([hidden]) .editor-filename [title="docs/joint.txt"]',
        )
        .waitFor();
      await leo.context().setOffline(false);
      await connection(leo, "online");
      await saved(leo);
      // Both clients inserted at the same position. Either Yjs order is valid,
      // provided all three clients receive the same complete, durable result.
      await expectText(leo, "Leolocalcloud", "Leocloudlocal");
      const merged = await lines(leo).textContent();
      await Promise.all([mia, sam].map((page) => expectText(page, merged)));
      await leo
        .locator(
          '.workspace-editor:not([hidden]) .editor-filename [title="docs/joint.txt"]',
        )
        .waitFor();
      const saving = sam.waitForEvent("download");
      await button(sam, "下载项目").click();
      const archive = await saving;
      assert.equal(archive.suggestedFilename(), "一起写代码.zip");
      const entries = unzipSync(await readFile(await archive.path()));
      assert.equal(Buffer.from(entries["docs/joint.txt"]).toString(), merged);
      assert.equal(entries["src/shared.txt"], undefined);
      await leo.reload();
      await connection(leo, "online");
      await leo
        .locator(
          '.workspace-editor:not([hidden]) .editor-filename [title="docs/joint.txt"]',
        )
        .waitFor();
      await expectText(leo, merged);
      assert.deepEqual(await tabs.locator(".tab-select").allTextContents(), [
        "joint.txt",
        "README.md",
      ]);
      assert.equal(
        await tab("docs/joint.txt").getAttribute("aria-current"),
        "page",
      );
      t.diagnostic(
        "Filtering, stable file IDs, offline merge and reload verified.",
      );

      // Close the entire page while two different documents are offline.
      await readme.click();
      await connection(leo, "online");
      await tab("docs/joint.txt").click();
      await leo.context().setOffline(true);
      await connection(leo, "offline");
      await append(leo, "A");
      await append(leo, "B");
      await leo.getByText("草稿已存本机", { exact: true }).waitFor();
      await tab("README.md").click();
      await append(leo, "draftREADME");
      await leo
        .locator(".workspace-editor:not([hidden])")
        .getByText("草稿已存本机")
        .waitFor();
      assert.equal(await tabs.locator("i").count(), 2);
      await leo.goto("about:blank");
      await append(mia, "X");
      await saved(mia);
      await leo.context().setOffline(false);
      // Reuse the same IndexedDB under a different editor account.
      const switchAccount = async (login) => {
        const response = await leo.request.post(
          origin + "/api/v1/auth/demo/" + login,
          { headers: { origin } },
        );
        assert.ok(response.ok());
        await leo.goto(shared.href);
        await connection(leo, "online");
      };
      await switchAccount("Mia");
      await expectText(leo, merged + "X");
      assert.equal(await tabs.locator(".editor-tab").count(), 1);
      await switchAccount("Leo");
      await saved(leo);
      await tab("README.md").click();
      await saved(leo);
      assert.match(await lines(leo).textContent(), /draftREADME/);
      await tab("关闭 README.md").click();
      assert.equal(leo.url(), shared.href);
      await expectText(leo, merged + "ABX", merged + "XAB");
      const recovered = await lines(leo).textContent();
      await expectText(mia, recovered);
      await expectText(sam, recovered);
      await leo.waitForFunction(async () => {
        const db = await new Promise((resolve) => {
          const request = indexedDB.open("weforge-drafts");
          request.onsuccess = () => resolve(request.result);
        });
        const count = db.transaction("updates").objectStore("updates").count();
        db.close();
        return new Promise((resolve) => {
          count.onsuccess = () => resolve(count.result === 0);
        });
      });
      await leo.reload();
      await connection(leo, "online");
      await expectText(leo, recovered);
      assert.equal(await tabs.locator(".editor-tab").count(), 1);
      t.diagnostic(
        "Two local drafts survived page teardown, merged once and cleared after ack.",
      );

      await button(mia, "分享工作区").click();
      mia.once("dialog", (dialog) => dialog.accept());
      await button(mia, "移除成员 Sam").click();
      await mia.getByText("已移除 Sam。", { exact: true }).waitFor();
      await button(mia, "关闭").click();
      // Publishing the next edit triggers authorization on the existing socket.
      await append(mia, "next");
      await saved(mia);
      await expectText(leo, recovered + "next");
      await connection(sam, "blocked");
      assert.equal(await lines(sam).textContent(), recovered);
      await sam.reload();
      await sam
        .getByRole("alert")
        .filter({ hasText: "无法访问这个工作区" })
        .waitFor();
      assert.equal(await sam.locator(".workspace-editor").count(), 0);

      // Deleting a just-edited file must use the acknowledged revision,
      // without refreshing the explorer or discarding a newer remote write.
      await button(leo, "新建文件").click();
      const temporary = "cafe\u0301.txt";
      await leo.getByLabel("文件路径").fill(temporary);
      await button(leo, "创建").click();
      await leo
        .locator(".workspace-editor:not([hidden]) .editor-filename")
        .filter({ hasText: temporary })
        .waitFor();
      await connection(leo, "online");
      await append(leo, "temporary");
      await saved(leo);
      const remoteFile = mia.getByRole("link", {
        name: temporary,
        exact: true,
      });
      await remoteFile.waitFor();
      await filter.fill(" CAFÉ ");
      await mia.getByText("显示 1 / 4 个文件").waitFor();
      await remoteFile.waitFor();
      assert.equal(mia.url(), shared.href);
      await expectText(mia, recovered + "next");
      await button(leo, "管理文件 " + temporary).click();
      await button(leo, "删除…").click();
      await button(leo, "确认删除").click();
      await remoteFile.waitFor({ state: "hidden" });
      await mia.getByText("没有匹配的文件").waitFor();
      await filter.press("Escape");
      await mia.getByRole("link", { name: "docs/joint.txt" }).waitFor();
      t.diagnostic(
        "Unicode filtering, hidden drafts and live file counts verified.",
      );
      await tab("docs/joint.txt").click();
      await leo.context().setOffline(true);
      await connection(leo, "offline");
      await append(leo, "private");
      await leo.getByText("草稿已存本机", { exact: true }).waitFor();
      const demote = await mia.request.post(
        origin + "/api/v1" + shared.pathname + "/members",
        {
          headers: { origin },
          data: { login: "Leo", role: "viewer" },
        },
      );
      assert.ok(demote.ok());
      await leo.context().setOffline(false);
      await connection(leo, "blocked");
      await expectText(leo, recovered + "nextprivate");
      await expectText(mia, recovered + "next");
      leo.once("dialog", (dialog) => dialog.accept());
      await button(leo, "放弃本机草稿").click();
      await leo.getByText("本机草稿已清除。请关闭并重新打开文件。").waitFor();
      await leo.reload();
      await connection(leo, "online");
      await expectText(leo, recovered + "next");
      await button(leo, "退出").click();
      await leo
        .getByRole("link", { name: "登录本地体验", exact: true })
        .first()
        .waitFor();
      await leo.goto(origin + "/login");
      await leo.getByRole("button", { name: /Leo/ }).waitFor();
      await expectText(mia, recovered + "next");
      await mia.addInitScript(() => {
        for (const key of ["indexedDB", "sessionStorage"]) {
          Object.defineProperty(window, key, {
            get() {
              throw new Error("disabled");
            },
          });
        }
      });
      await mia.reload();
      await connection(mia, "online");
      assert.equal(await miaTabs.locator(".editor-tab").count(), 1);
      await mia.context().setOffline(true);
      await connection(mia, "offline");
      await append(mia, "fallback");
      await mia.getByText("本机保存失败，请保留页面").waitFor();
      await mia.context().setOffline(false);
      await saved(mia);
      await expectText(mia, recovered + "nextfallback");
      assert.deepEqual(errors, []);
      t.diagnostic(
        "Viewer restrictions, live revocation and isolated logout verified.",
      );
    } finally {
      await browser.close();
    }
  },
);

test(
  "named versions, read-only comparisons and concurrent restores in three browsers",
  { timeout: 120000 },
  async (t) => {
    await startDemo(t);
    const channel =
      process.env.WEFORGE_BROWSER_CHANNEL ||
      (process.platform === "win32" && !existsSync(chromium.executablePath())
        ? "msedge"
        : undefined);
    const browser = await chromium.launch({ channel });
    try {
      const errors = [];
      const [mia, leo, sam] = await Promise.all(
        ["Mia", "Leo", "Sam"].map((login) => signIn(browser, login, errors)),
      );
      await mia.getByRole("link", { name: /一起写代码/ }).click();
      await button(mia, "新建文件").click();
      await mia.getByLabel("文件路径").fill("src/history.ts");
      await button(mia, "创建").click();
      await mia.locator('.editor-filename [title="src/history.ts"]').waitFor();
      await connection(mia, "online");
      for (const page of [leo, sam]) {
        await page.goto(mia.url());
        await connection(page, "online");
      }
      const openHistory = async (page) => {
        await button(page, "版本历史").click();
        const dialog = page.getByRole("dialog", { name: "版本历史" });
        await dialog.waitFor();
        return dialog;
      };
      const saveVersion = async (label) => {
        const dialog = await openHistory(mia);
        await dialog.getByLabel("版本名称").fill(label);
        await button(dialog, "保存版本").click();
        await dialog.getByRole("button", { name: new RegExp(label) }).waitFor();
        await button(dialog, "关闭").click();
      };
      await append(mia, "alpha");
      await saved(mia);
      await saveVersion("初稿");
      await append(leo, "Beta");
      await saved(leo);
      await expectText(mia, "alphaBeta");
      await saveVersion("二稿");
      await sam.setViewportSize({ width: 375, height: 812 });
      const view = await openHistory(sam);
      await view.getByRole("button", { name: /初稿/ }).click();
      await view.locator(".history-diff .monaco-diff-editor").waitFor();
      assert.equal(await button(view, "还原此版本").count(), 0);
      assert.equal(await button(view, "保存版本").count(), 0);
      assert.ok(
        await view.evaluate(
          (dialog) => dialog.scrollWidth <= dialog.clientWidth + 1,
        ),
      );
      await button(view, "关闭").click();
      const history = await openHistory(mia);
      await history.getByRole("button", { name: /初稿/ }).click();
      await history.getByLabel("比较目标版本").selectOption({ index: 1 });
      await history.locator(".history-diff .monaco-diff-editor").waitFor();
      assert.equal(await button(history, "还原此版本").count(), 0);
      await history.getByLabel("比较目标版本").selectOption("");
      await button(history, "还原此版本").waitFor();
      await append(leo, "Gamma");
      await saved(leo);
      await history.getByText(/文件有新修改/).waitFor();
      assert.equal(await button(history, "还原此版本").count(), 0);
      await button(history, "刷新历史").click();
      await button(history, "还原此版本").waitFor();
      mia.once("dialog", (dialog) => dialog.accept());
      await button(history, "还原此版本").click();
      await history.waitFor({ state: "hidden" });
      await Promise.all(
        [mia, leo, sam].map((page) => expectText(page, "alpha")),
      );
      const backup = await openHistory(leo);
      await backup.getByRole("button", { name: /还原前备份/ }).click();
      leo.once("dialog", (dialog) => dialog.accept());
      await button(backup, "还原此版本").click();
      await backup.waitFor({ state: "hidden" });
      await Promise.all(
        [mia, leo, sam].map((page) => expectText(page, "alphaBetaGamma")),
      );
      await mia.reload();
      await connection(mia, "online");
      await expectText(mia, "alphaBetaGamma");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
