// The history of AG-UI runs on this page: every step of every free-text edit
// stays on screen with its duration. Event text is set with textContent.
// A dropped stream is "unknown", never "failed": the server may have applied it.
(function () {
  "use strict";
  const MAX_RUNS = 10;

  function start(prompt, at) {
    return { prompt, at, steps: [], state: "running", reply: "", end: null };
  }
  /** Folds one AG-UI event, received at `at` ms, into the run. */
  function apply(run, event, at) {
    const last = run.steps[run.steps.length - 1];
    switch (event.type) {
      case "STEP_STARTED":
        run.steps.push({ name: event.stepName, at, ms: null, state: "running" });
        break;
      case "STEP_FINISHED":
        if (last && last.name === event.stepName) { last.state = "done"; last.ms = at - last.at; }
        break;
      case "TEXT_MESSAGE_CONTENT":
        run.reply += event.delta;
        break;
      case "RUN_FINISHED":
        run.state = "done"; run.end = at;
        break;
      case "RUN_ERROR":
        fail(run, event.message, at);
        break;
    }
    return run;
  }
  /** Refused or failed: nothing was changed. */
  function fail(run, message, at) {
    close(run, "failed", at);
    run.reply = message;
    return run;
  }
  /** The outcome could not be observed. */
  function lose(run, at) {
    close(run, "unknown", at);
    run.reply = "";
    return run;
  }
  function close(run, state, at) {
    for (const s of run.steps) if (s.state === "running") { s.state = state; s.ms = at - s.at; }
    run.state = state; run.end = at;
  }

  const seconds = (ms) => (ms < 100 ? "<0.1" : (ms / 1000).toFixed(1));
  const STEP = {
    generate: ["generate · the model writes the layout", "generate · модель пишет раскладку"],
    validate: ["validate · checked against the catalog", "validate · проверка по каталогу"],
    retry: ["retry · the model corrects it", "retry · модель исправляет"],
  };
  const MARK = { running: "…", done: "✓", failed: "✗", unknown: "?" };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function bi(node, en, ru) {
    node.appendChild(el("span", "l en", en));
    node.appendChild(el("span", "l ru", ru));
    return node;
  }

  /** The log inside `box`, newest run first. */
  function mount(box) {
    const runs = [];
    function render() {
      box.replaceChildren();
      box.hidden = !runs.length;
      for (const run of runs) {
        const item = el("li", "run " + run.state);
        item.appendChild(el("p", "run-prompt", run.prompt));
        const steps = el("ol", "run-steps");
        for (const s of run.steps) {
          const text = STEP[s.name] || [s.name, s.name];
          const time = s.ms == null ? "" : " · " + seconds(s.ms) + " s";
          const li = el("li", s.state);
          li.appendChild(el("b", null, MARK[s.state]));
          bi(li, text[0] + time, text[1] + time.replace(" s", " с"));
          steps.appendChild(li);
        }
        item.appendChild(steps);
        const total = run.end == null ? "" : seconds(run.end - run.at);
        const result = el("p", "run-result");
        if (run.state === "running") bi(result, "AG-UI run in progress…", "Идёт запуск AG-UI…");
        else if (run.state === "unknown") bi(result, "The connection dropped: the edit may or may not have been applied; check the dashboard.", "Соединение оборвалось: правка могла примениться, а могла и нет; проверьте дашборд.");
        else result.textContent = run.reply || "OK";
        item.appendChild(result);
        if (run.state !== "running") {
          const word = { done: "RUN_FINISHED", failed: "RUN_ERROR", unknown: "no final event" }[run.state];
          item.appendChild(el("p", "run-meta", "AG-UI · " + word + " · " + total + " s"));
        }
        box.appendChild(item);
      }
    }
    return {
      add(run) { runs.unshift(run); runs.length = Math.min(runs.length, MAX_RUNS); render(); },
      render,
    };
  }

  window.GmRunLog = { start, apply, fail, lose, mount };
})();
