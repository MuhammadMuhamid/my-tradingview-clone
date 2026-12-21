"use client";
/**
 * R25 §4: the Manual's quick guide — progressive disclosure for a reader who
 * is not technical.
 *
 * One shared shape per topic (`ManualTopic`): what it does → How to → Example,
 * then "More detail" and "Advanced" folded in the shared `Disclosure`. A
 * search box filters the topic list on the client; a Basic/Advanced switch
 * (persisted in localStorage) hides or shows the Advanced folds everywhere.
 * The page around it stays a static server component; this is its one
 * interactive island and it fetches nothing.
 */
import { useEffect, useId, useMemo, useState } from "react";
import { Disclosure, Segmented, TextInput } from "@/components/ui";
import { ManualLink } from "@/components/ManualLink";
import {
  filterTopics, TOPIC_GROUP_TITLES, type ManualTopicSpec, type TopicGroup,
} from "@/app/getting-started/topics";

export type ManualMode = "basic" | "advanced";
export const MANUAL_MODE_KEY = "ts.manual.mode";

function readMode(): ManualMode {
  try {
    return window.localStorage.getItem(MANUAL_MODE_KEY) === "advanced" ? "advanced" : "basic";
  } catch {
    return "basic";
  }
}

export function ManualTopic({ topic, mode }: { topic: ManualTopicSpec; mode: ManualMode }) {
  return (
    <article id={topic.id} aria-labelledby={`${topic.id}-heading`} data-manual-topic={topic.id}
      className="scroll-mt-14 rounded-md border border-border bg-surface p-4">
      <h3 id={`${topic.id}-heading`} className="text-[15px] font-semibold text-ink">{topic.title}</h3>
      <p className="mt-1 text-sm leading-6 text-ink">{topic.what}</p>
      <h4 className="mt-3 text-[13px] font-semibold text-ink">How to</h4>
      <ol className="mt-1 list-decimal space-y-1 pl-5 text-sm leading-6 text-ink-muted">
        {topic.steps.map((step) => <li key={step}>{step}</li>)}
      </ol>
      <p className="mt-3 rounded bg-surface-2 px-3 py-2 text-sm leading-6 text-ink-muted">
        <span className="font-medium text-ink">Example: </span>{topic.example}
      </p>
      <div className="mt-3 space-y-2">
        <Disclosure summary="More detail" bodyClassName="text-sm leading-6" className="block">
          <ul className="list-disc space-y-1 pl-5">{topic.more.map((line) => <li key={line}>{line}</li>)}</ul>
        </Disclosure>
        {mode === "advanced" && (
          <Disclosure summary="Advanced" bodyClassName="text-sm leading-6" className="block">
            <ul className="list-disc space-y-1 pl-5" data-manual-advanced>
              {topic.advanced.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </Disclosure>
        )}
      </div>
      {topic.links.length > 0 && (
        <p className="mt-3 text-[13px] text-ink-muted">
          Go to:{" "}
          {topic.links.map((link, i) => (
            <span key={link.href}>{i > 0 && " · "}<ManualLink href={link.href}>{link.label}</ManualLink></span>
          ))}
        </p>
      )}
    </article>
  );
}

export function ManualGuide({ topics }: { topics: readonly ManualTopicSpec[] }) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<ManualMode>("basic");
  const searchId = useId();
  // Read after mount: the server render is Basic, and a stored Advanced follows.
  useEffect(() => { setMode(readMode()); }, []);
  const changeMode = (next: ManualMode) => {
    setMode(next);
    try { window.localStorage.setItem(MANUAL_MODE_KEY, next); } catch { /* private mode: not remembered */ }
  };
  const shown = useMemo(() => filterTopics(topics, query), [topics, query]);
  const groups = (Object.keys(TOPIC_GROUP_TITLES) as TopicGroup[])
    .map((group) => ({ group, items: shown.filter((t) => t.group === group) }))
    .filter((g) => g.items.length > 0);

  return (
    <section id="guide" aria-labelledby="guide-heading" className="scroll-mt-14" data-manual-guide>
      <h2 id="guide-heading" className="text-base font-semibold text-ink">Quick guide</h2>
      <p className="mt-1 text-sm leading-6 text-ink-muted">
        Each topic says what a feature does, then how to use it step by step, with an example. Open
        More detail for the reasons and rules; switch to Advanced for the precise technical behaviour.
        The <ManualLink href="#reference">full reference</ManualLink> below has every rule and status word.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <label htmlFor={searchId} className="sr-only">Search the manual</label>
        <TextInput id={searchId} type="search" placeholder="Search topics — e.g. halt, backtest, 2FA"
          value={query} onChange={(e) => setQuery(e.target.value)} className="min-w-0 flex-1 sm:max-w-sm" />
        <Segmented<ManualMode> label="Detail level" value={mode} onChange={changeMode}
          options={[{ value: "basic", label: "Basic" }, { value: "advanced", label: "Advanced" }]} />
      </div>

      <nav aria-label="Quick guide topics" className="mt-3">
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[13px]">
          {groups.flatMap((g) => g.items).map((t) => (
            // accent-is-meaning: a hyperlink to the topic's anchor, like every Manual link
            <li key={t.id}><a href={`#${t.id}`} className="text-accent underline-offset-2 hover:underline">{t.title}</a></li>
          ))}
        </ul>
      </nav>

      <p role="status" className="sr-only">{query ? `${shown.length} of ${topics.length} topics match` : ""}</p>
      {shown.length === 0 ? (
        <p className="mt-4 text-sm text-ink-muted" data-manual-empty>
          No topic matches &ldquo;{query}&rdquo;. Try a shorter word, or read the <ManualLink href="#reference">full reference</ManualLink> below.
        </p>
      ) : (
        <div className="mt-4 space-y-6">
          {groups.map(({ group, items }) => (
            <div key={group}>
              <p className="text-[13px] font-semibold uppercase tracking-wide text-ink-faint">{TOPIC_GROUP_TITLES[group]}</p>
              <div className="mt-2 space-y-3">
                {items.map((topic) => <ManualTopic key={topic.id} topic={topic} mode={mode} />)}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
