/**
 * R25 §4: the Manual's quick guide.
 *
 * - every topic renders the progressive-disclosure shape: what it does, How to
 *   steps, an example, a folded More detail;
 * - the search box filters the topic list (and the topic index) on the client,
 *   and says so when nothing matches;
 * - Basic hides the Advanced folds; Advanced shows them, and the choice is
 *   remembered in localStorage.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act, fireEvent } from "@testing-library/react";
import { closeBrowser, render, resetBrowser } from "./harness/env";
import { MANUAL_MODE_KEY, ManualGuide } from "@/components/manual/ManualGuide";
import { TOPIC_GROUP_TITLES, TOPICS } from "@/app/getting-started/topics";

beforeEach(() => { resetBrowser(); window.localStorage.removeItem(MANUAL_MODE_KEY); });
after(closeBrowser);

const topicIds = (root: HTMLElement): string[] =>
  [...root.querySelectorAll<HTMLElement>("[data-manual-topic]")].map((el) => el.dataset.manualTopic!);

test("every topic renders what it does, How to steps, an example and a folded More detail", () => {
  const view = render(<ManualGuide topics={TOPICS} />);
  const root = view.container as HTMLElement;
  const groupOrder = Object.keys(TOPIC_GROUP_TITLES);
  const expected = [...TOPICS].sort((a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group)).map((t) => t.id);
  assert.deepEqual(topicIds(root), expected, "topics render grouped, in the group order, source order within a group");
  assert.equal(topicIds(root).length, TOPICS.length, "every topic is listed");
  for (const topic of TOPICS) {
    const el = root.querySelector<HTMLElement>(`#${topic.id}`)!;
    assert.ok(el, `${topic.id} has an anchor`);
    assert.ok(el.textContent!.includes(topic.what));
    assert.ok(el.textContent!.includes("How to"));
    assert.equal(el.querySelectorAll("ol > li").length, topic.steps.length);
    assert.ok(el.textContent!.includes(topic.example));
    const details = [...el.querySelectorAll("details")];
    assert.equal(details.length, 1, "Basic mode: only More detail");
    assert.equal(details[0]!.open, false, "More detail starts folded");
    assert.match(details[0]!.querySelector("summary")!.textContent!, /More detail/);
    // Native disclosure: opening it is the browser's, the content is in the DOM.
    details[0]!.open = true;
    assert.ok(details[0]!.textContent!.includes(topic.more[0]!));
  }
  // The index links to every topic's anchor.
  const index = [...root.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Quick guide topics"] a')];
  assert.deepEqual(index.map((a) => a.getAttribute("href")), topicIds(root).map((id) => `#${id}`));
});

test("search filters the topics and the index, word by word, and says when nothing matches", () => {
  const view = render(<ManualGuide topics={TOPICS} />);
  const root = view.container as HTMLElement;
  const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  assert.ok(search, "there is a search box");

  fireEvent.change(search, { target: { value: "halt" } });
  const halt = topicIds(root);
  assert.ok(halt.includes("guide-bot"), "halt finds the Execution Bot topic");
  assert.ok(!halt.includes("guide-indicators"), "…and not Indicators");
  assert.ok(halt.length < TOPICS.length);
  const index = root.querySelectorAll('nav[aria-label="Quick guide topics"] a');
  assert.equal(index.length, halt.length, "the index follows the filter");

  fireEvent.change(search, { target: { value: "TWO-FACTOR recovery" } });
  assert.deepEqual(topicIds(root), ["guide-profile"], "case-insensitive, every word must match");

  fireEvent.change(search, { target: { value: "zzzz-no-such-topic" } });
  assert.equal(topicIds(root).length, 0);
  assert.ok(root.querySelector("[data-manual-empty]"), "an empty result says so");

  fireEvent.change(search, { target: { value: "" } });
  assert.equal(topicIds(root).length, TOPICS.length, "clearing the search shows everything again");
});

test("Basic hides the Advanced folds; Advanced shows them and is remembered", () => {
  const view = render(<ManualGuide topics={TOPICS} />);
  const root = view.container as HTMLElement;
  assert.equal(root.querySelectorAll("[data-manual-advanced]").length, 0, "Basic is the default");

  const advanced = [...root.querySelectorAll("button")].find((b) => b.textContent === "Advanced")!;
  assert.ok(advanced, "there is an Advanced switch");
  act(() => { fireEvent.click(advanced); });
  assert.equal(root.querySelectorAll("[data-manual-advanced]").length, TOPICS.length,
    "every topic gains its Advanced fold");
  assert.equal(window.localStorage.getItem(MANUAL_MODE_KEY), "advanced");
  view.unmount();

  // A fresh visit restores the remembered choice.
  const again = render(<ManualGuide topics={TOPICS} />);
  assert.equal((again.container as HTMLElement).querySelectorAll("[data-manual-advanced]").length, TOPICS.length);
});
