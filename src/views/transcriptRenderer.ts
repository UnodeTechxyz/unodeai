/** Shared reconciliation source injected in both concrete chat surfaces. */
export const WEBVIEW_TRANSCRIPT_RENDERER_SOURCE = String.raw`
    const liveVersionByNode = new WeakMap();
    let transcriptTail;
    let transcriptTailKey;

    function itemKey(m) {
      if (m.kind === 'toolGroup') return 'toolGroup:' + m.tools.map(itemKey).join('|');
      const item = projectionReducer.current().orderedItems.find(item => item.row === m);
      if (!item) throw new Error('Reconciler received a row outside the accepted projection');
      if (m.kind === 'tool' && m.phase === 'use' && typeof runningToolFacts === 'function') {
        const { label, start } = runningToolFacts(m);
        return JSON.stringify([item.id, item.version, label, start]);
      }
      return m.live ? item.id + ':live' : item.id + ':' + item.version;
    }

    function tagProjectedNode(node, row) {
      const rows = row.kind === 'toolGroup' ? row.tools : [row];
      const accepted = projectionReducer.current().orderedItems;
      node.dataset.projectionIds = JSON.stringify(rows.map(row => accepted.find(item => item.row === row)?.id).filter(Boolean));
    }

    function observeMountedTranscript(snapshot) {
      if (!snapshot || (state.repair && state.repair !== 'missing-credential') || firstUseState() || !state.selectedAgentId) return;
      const expected = snapshot.orderedItems.filter(item => !item.row.beforeOldest && (!item.row.notice || !item.row.notice.hidden));
      const mounted = new Set();
      const walk = (node) => {
        if (node.dataset && node.dataset.projectionIds) {
          for (const id of JSON.parse(node.dataset.projectionIds)) mounted.add(id);
        }
        for (const child of Array.from(node.children || [])) walk(child);
      };
      walk(transcript);
      const missing = expected.filter(item => !mounted.has(item.id)).map(item => ({ id: item.id, delivery: item.row.live ? 'live' : 'committed' }));
      if (missing.length) vscode.postMessage({ command: 'renderedTranscriptItemsMissing', agentId: snapshot.identity.agentId,
        cause: 'unexplained', previousItemCount: expected.length, nextItemCount: expected.length - missing.length,
        missing, epochChanged: false });
    }

    // A validated frame changes exactly one trailing live row, not the dock or committed DOM.
    function renderTranscriptFrame(item, patch) {
      if ((state.repair && state.repair !== 'missing-credential') || firstUseState() || !state.selectedAgentId) return;
      const stick = shouldAutoScroll(isNearBottom());
      const key = item.id + ':live';
      let node = nodeByKey.get(key);
      const inserted = !node;
      if (!node) {
        node = renderMessage({ ...item.row, blocks: [] });
        node.dataset.projectionIds = JSON.stringify([item.id]);
        const tail = document.getElementById('thinking-indicator');
        const status = typeof pmLive === 'undefined' ? null : pmLive;
        transcript.insertBefore(node, tail || status);
        nodeByKey.set(key, node);
      }
      const root = node.querySelector('[data-live-blocks="true"]');
      if (root) applyPacedLiveBlocks(root, { kind: item.row.kind, replaceFrom: inserted ? 0 : patch.replaceFrom,
        blocks: inserted ? item.row.blocks : patch.blocks, flush: inserted });
      liveVersionByNode.set(node, item.version);
      if (stick) scheduleBottomSettle(inserted);
      // Running/phase changes arrive as semantic commits; the existing liveness tail keeps its clock.
      updateComposer();
    }

    function renderTranscript() {
      let agentChanged = false;
      if (state.selectedAgentId !== lastRenderedAgentId) {
        nodeByKey.clear(); // different agent → its keys don't carry over
        lastRenderedAgentId = state.selectedAgentId;
        agentChanged = true;
        pendingTranscriptFocus = null; // nor does a focus place kept for its page
        keptTabStart = null;
      }
      // Functions of this page are also run on their own in tests, without the first-use helpers.
      const firstUse = typeof firstUseState === 'function' ? firstUseState() : null;
      if (firstUse) {
        renderFirstUseBlock(firstUse);
        nodeByKey.clear();
        clearLivenessClock();
        return;
      }
      if (typeof firstUseState === 'function') firstUseBlockKey = '';
      if (state.repair && state.repair !== 'missing-credential') {
        transcript.replaceChildren(repairCard(state.repair));
        nodeByKey.clear();
        clearLivenessClock();
        return;
      }
      if (!state.selectedAgentId) {
        transcript.replaceChildren(empty('No agents yet.'));
        nodeByKey.clear();
        clearLivenessClock();
        return;
      }
      const stick = shouldAutoScroll(isNearBottom());
      const scrollBefore = transcript.scrollTop;
      const keep = stick ? null : transcriptViewAnchor();
      // A rebuilt or moved card can lose focus. Capture its place before changing the DOM.
      const focusKeep = agentChanged ? null : transcriptFocusAnchor();
      const items = coalesceReadToolRuns(projectedRows().filter(m => (!m.notice || !m.notice.hidden) && !m.beforeOldest));
      const mounted = Array.from(transcript.children);
      const mountedIds = new Set(mounted.flatMap(node => JSON.parse(node.dataset?.projectionIds || '[]')));
      const seen = new Set();
      const ordered = [];
      let insertedNewNode = false;
      for (const m of items) {
        const key = itemKey(m);
        seen.add(key);
        const cached = nodeByKey.get(key);
        const node = cached || renderMessage(m);
        if (!cached) {
          tagProjectedNode(node, m);
          if (JSON.parse(node.dataset?.projectionIds || '[]').some(id => !mountedIds.has(id))) insertedNewNode = true;
        }
        if (m.live) {
          const { version } = projectionReducer.current().orderedItems.find(item => item.row === m);
          if (liveVersionByNode.get(node) !== version) {
            const root = node.querySelector('[data-live-blocks="true"]');
            if (root) applyPacedLiveBlocks(root, { kind: m.kind, replaceFrom: 0, blocks: m.blocks || [], flush: !cached });
            liveVersionByNode.set(node, version);
          }
        }
        nodeByKey.set(key, node);
        ordered.push(node);
      }
      for (const key of Array.from(nodeByKey.keys())) {
        if (!seen.has(key)) nodeByKey.delete(key);
      }
      const liveness = currentLiveness(items);
      let tailKey;
      if (liveness) {
        const progress = state.turnPhases?.[state.selectedAgentId]?.progressSummary;
        tailKey = JSON.stringify([state.selectedAgentId, liveness, progress]);
        if (tailKey !== transcriptTailKey) transcriptTail = livenessIndicator(liveness);
        ordered.push(transcriptTail);
      } else if (!items.length) {
        const sel = selectedAgent();
        const solo = (state.agents || []).find((a) => a.role === 'solo');
        const pm = typeof mainContact === 'function' ? mainContact() : undefined;
        tailKey = JSON.stringify([state.selectedAgentId, sel?.name, solo?.id, pm?.id, pm?.name]);
        if (tailKey !== transcriptTailKey) {
          transcriptTail = pm && sel?.id === pm.id ? pmSoloHint(solo?.id)
            : pm && sel && sel.role !== 'solo' ? teammateHint(sel, pm)
            : empty('No messages with this agent yet.');
        }
        ordered.push(transcriptTail);
      }
      transcriptTailKey = tailKey;
      if (typeof pmLive !== 'undefined' && pmLive) ordered.push(pmLive);
      const retained = new Set(ordered);
      for (const node of mounted) {
        if (!retained.has(node)) transcript.removeChild(node);
      }
      for (let index = 0; index < ordered.length; index++) {
        const at = transcript.children[index] || null;
        if (at !== ordered[index]) transcript.insertBefore(ordered[index], at);
      }

      restoreTranscriptFocus(focusKeep);
      syncLivenessClock();
      if (stick) {
        // Detaching a focused or tall card can change scrollTop before the new items are mounted.
        if (insertedNewNode && transcript.scrollTop !== scrollBefore) transcript.scrollTop = scrollBefore;
        scheduleBottomSettle(insertedNewNode);
      } else if (keep) {
        restoreTranscriptView(keep);
      }
    }

`;
