/** keyboard-first session search. pure filter + tiny DOM overlay. */

/** case-insensitive match on id, run id, model(s), and dude hash/revision. */
export function filterSessions(sessions, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return [...(sessions ?? [])];
  return (sessions ?? []).filter((s) => {
    const hay = [
      s.sessionId,
      s.runId,
      ...(s.models ?? []),
      ...(s.dudeVersions ?? []),
      s.dudeVersion,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

export function openSearch({ input, list, sessions, onOpen }) {
  input.hidden = false;
  const render = () => {
    const matches = filterSessions(sessions, input.value);
    list.innerHTML = "";
    for (const s of matches.slice(0, 20)) {
      const row = document.createElement("button");
      row.className = "search-row";
      row.textContent = s.title || s.sessionId;
      row.addEventListener("click", () => onOpen?.(s));
      list.appendChild(row);
    }
    return matches;
  };
  input.addEventListener("input", render);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      const matches = filterSessions(sessions, input.value);
      if (matches.length) onOpen?.(matches[matches.length - 1]);
    }
    if (event.key === "Escape") closeSearch({ input, list });
  });
  input.focus();
  return render();
}

export function applySearch(sessions, query) {
  return filterSessions(sessions, query);
}

export function closeSearch({ input, list }) {
  input.hidden = true;
  input.value = "";
  list.innerHTML = "";
}
