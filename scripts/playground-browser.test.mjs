import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromium } from "playwright-core";

test(
  "the standalone page works from disk, with all network access offline",
  { timeout: 60000 },
  async (t) => {
    let step = "open offline file";
    t.after(() => {
      if (!t.passed && process.env.GITHUB_ACTIONS === "true")
        console.error(
          "::error file=scripts/playground-browser.test.mjs::Offline browser test failed at " +
            step,
        );
    });
    const file = new URL("../dist/playground/WeForge.html", import.meta.url);
    assert.ok(existsSync(file), "Run npm run build:playground first.");
    const edge =
      process.platform === "win32" && !existsSync(chromium.executablePath());
    const browser = await chromium.launch({
      channel:
        process.env.WEFORGE_BROWSER_CHANNEL || (edge ? "msedge" : undefined),
    });
    t.after(() => browser.close());
    const context = await browser.newContext({
      offline: true,
      locale: "zh-CN",
      viewport: { width: 1360, height: 900 },
    });
    const faults = [];
    context.on("request", (req) => {
      if (/^https?:/i.test(req.url()))
        faults.push("Unexpected network request");
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on("pageerror", (error) => faults.push(error.message));
    await page.goto(file.href);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const docs = page.locator(".demo-editor .view-lines");
    const type = async (index, value) => {
      await docs.nth(index).click({ position: { x: 20, y: 9 } });
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.insertText(value);
    };
    const both = async (tokens, absent = []) =>
      page.waitForFunction(
        ({ words, absent }) => {
          const texts = Array.from(
            document.querySelectorAll(".demo-editor .view-lines"),
            (el) => el.textContent,
          );
          return (
            texts.length === 2 &&
            texts[0] === texts[1] &&
            words.every((word) => texts[0].includes(word)) &&
            absent.every((word) => !texts[0].includes(word))
          );
        },
        { words: tokens, absent },
      );
    step = "two synchronized editors";
    await button("体验双人编辑").click();
    await type(0, "firstLocal");
    await both(["firstLocal"]);
    await type(1, "secondLocal");
    await both(["firstLocal", "secondLocal"]);
    step = "undo after rendering";
    await button("撤销 Mia 的修改").click();
    await both(["secondLocal"], ["firstLocal"]);
    assert.doesNotMatch(await docs.first().textContent(), /firstLocal/);
    step = "offline merge";
    await button("模拟断网").click();
    await type(0, "mergeLeft");
    await type(1, "mergeRight");
    assert.doesNotMatch(await docs.first().textContent(), /mergeRight/);
    await button("恢复连接").click();
    await both(["mergeLeft", "mergeRight", "secondLocal"]);
    step = "reset";
    await button("重置示例").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector(".demo-editor .view-lines")
          ?.textContent?.includes("greet") &&
        !document
          .querySelector(".demo-editor .view-lines")
          .textContent.includes("mergeLeft"),
    );
    await button("关闭").click();
    step = "mobile width";
    await page.setViewportSize({ width: 375, height: 812 });
    await page
      .locator(".preview-files button")
      .filter({ hasText: "style.css" })
      .click();
    await button("在双人编辑器中体验 style.css").click();
    await docs.last().waitFor();
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= window.innerWidth &&
          document.querySelector("dialog").scrollWidth <=
            document.querySelector("dialog").clientWidth,
      ),
    );
    await button("关闭").click();
    step = "deep link";
    await page.goto(file.href + "#demo");
    await page.reload();
    await docs.last().waitFor();
    await button("关闭").click();
    assert.equal(page.url(), file.href);
    step = "page or network errors";
    assert.deepEqual(faults, []);
  },
);
