import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { CF_NATIVE_BUTTON_CODE } from "./cf-native-button-code";

function setup(email = "member+tag@example.com", failSubmit = false) {
  const submissions: { method: string; action: string; target: string; email: string | null }[] = [];
  const observers: MutationObserver[] = [];
  const code = CF_NATIVE_BUTTON_CODE.replace("{{contact.email_address}}", email);
  const dom = new JSDOM(`<!doctype html><body>
    <div data-fia-toolkit="login"><a href="https://example.com/old" target="_blank"><span>My native button</span></a></div>
    <a id="unrelated" href="https://example.com/other">Other link</a>
    ${code}
  </body>`, {
    url: "https://members.example.com/dashboard",
    runScripts: "dangerously",
    beforeParse(window) {
      const Observer = window.MutationObserver;
      window.MutationObserver = class extends Observer {
        constructor(callback: MutationCallback) {
          super(callback);
          observers.push(this);
        }
      };
      window.HTMLFormElement.prototype.submit = function () {
        if (failSubmit) throw new Error("blocked");
        submissions.push({
          method: this.method,
          action: this.action,
          target: this.target,
          email: new window.FormData(this).get("email") as string | null,
        });
      };
    },
  });
  const close = dom.window.close.bind(dom.window);
  dom.window.close = () => {
    // jsdom removes window.document on close before queued observers have drained.
    observers.forEach(observer => observer.disconnect());
    close();
  };
  return { dom, submissions, document: dom.window.document };
}

test("uses the existing native button, strips its destination, and preserves its label", () => {
  const { dom, document } = setup();
  try {
    const anchor = document.querySelector("[data-fia-toolkit] a")!;
    assert.equal(anchor.hasAttribute("href"), false);
    assert.equal(anchor.hasAttribute("target"), false);
    assert.equal(anchor.getAttribute("role"), "button");
    assert.equal(anchor.getAttribute("tabindex"), "0");
    assert.equal(anchor.textContent, "My native button");
    assert.equal(document.querySelectorAll("button").length, 0);
    assert.equal(document.querySelector("#unrelated")!.getAttribute("href"), "https://example.com/other");
  } finally { dom.window.close(); }
});

test("nested button clicks submit exactly once, with email in the POST body only", () => {
  const { dom, document, submissions } = setup();
  try {
    let otherClickHandlerRan = false;
    document.querySelector("[data-fia-toolkit]")!.addEventListener("click", () => { otherClickHandlerRan = true; });
    const label = document.querySelector("span")!;
    label.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    label.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.deepEqual(submissions, [{
      method: "post",
      action: "https://toolkit.fearlessmarketinglab.com/api/auth/cf-login-button",
      target: "_top",
      email: "member+tag@example.com",
    }]);
    assert.equal(otherClickHandlerRan, false);
    assert.equal(document.querySelectorAll("form").length, 0);
    assert.equal(dom.window.location.href, "https://members.example.com/dashboard");
  } finally { dom.window.close(); }
});

test("Enter and Space activate the native button, without activating for other keys", async () => {
  for (const key of ["Enter", " "]) {
    const { dom, document, submissions } = setup();
    try {
      const anchor = document.querySelector("[data-fia-toolkit] a")!;
      anchor.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      assert.equal(submissions.length, 0);
      anchor.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      assert.equal(submissions.length, 1);
    } finally { dom.window.close(); }
  }
});

test("missing or unresolved member emails show an error instead of submitting", () => {
  for (const email of ["", "{{contact.email_address}}", "not-an-email"]) {
    const { dom, document, submissions } = setup(email);
    try {
      document.querySelector("span")!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
      assert.equal(submissions.length, 0);
      assert.match(document.querySelector('[role="alert"]')!.textContent!, /Unable to read your member email/);
    } finally { dom.window.close(); }
  }
});

test("handles mobile or late-rendered buttons and removes rewritten hrefs", async () => {
  const { dom, document, submissions } = setup();
  try {
    const nativeButton = document.createElement("button");
    nativeButton.setAttribute("data-fia-toolkit", "login");
    nativeButton.type = "submit";
    document.body.appendChild(nativeButton);
    const anchor = document.querySelector("[data-fia-toolkit] a")!;
    anchor.setAttribute("href", "https://example.com/rewritten");
    await new Promise(resolve => dom.window.setTimeout(resolve, 0));
    assert.equal(nativeButton.type, "button");
    assert.equal(anchor.hasAttribute("href"), false);
    nativeButton.click();
    assert.equal(submissions.length, 1);
  } finally { dom.window.close(); }
});

test("duplicate installation does not add submissions and returning to the page allows reuse", () => {
  const { dom, document, submissions } = setup();
  try {
    const script = document.createElement("script");
    script.textContent = document.querySelector("script")!.textContent;
    document.body.appendChild(script);
    const label = document.querySelector("span")!;
    label.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(submissions.length, 1);
    dom.window.dispatchEvent(new dom.window.Event("pageshow"));
    label.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(submissions.length, 2);
  } finally { dom.window.close(); }
});

test("middle clicks do not submit and submission failures allow retry", () => {
  const { dom, document, submissions } = setup("member@example.com", true);
  try {
    const label = document.querySelector("span")!;
    label.dispatchEvent(new dom.window.MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    assert.equal(submissions.length, 0);
    label.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /Unable to open the Toolkit/);
    assert.equal(document.querySelectorAll("form").length, 0);
    dom.window.HTMLFormElement.prototype.submit = function () { submissions.push({ method: this.method, action: this.action, target: this.target, email: "member@example.com" }); };
    label.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(submissions.length, 1);
  } finally { dom.window.close(); }
});
