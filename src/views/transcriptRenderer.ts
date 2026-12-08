/** Shared reconciliation source injected in both concrete chat surfaces. */
export const WEBVIEW_TRANSCRIPT_RENDERER_SOURCE = String.raw`
    function itemKey(m) {
      if (m.kind === 'toolGroup') return 'toolGroup:' + m.tools.map(itemKey).join('|');
      const item = projectionReducer.current().orderedItems.find(item => item.row === m);
      if (!item) throw new Error('Reconciler received a row outside the accepted projection');
      return m.live ? item.id + ':live' : item.id + ':' + item.version;
    }

    function tagProjectedNode(node, row) {
      const rows = row.kind === 'toolGroup' ? row.tools : [row];
      const accepted = projectionReducer.current().orderedItems;
      node.dataset.projectionIds = JSON.stringify(rows.map(row => accepted.find(item => item.row === row)?.id).filter(Boolean));
    }

    function observeMountedTranscript(snapshot) {
      if (!snapshot || state.repair || firstUseState() || !state.selectedAgentId) return;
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
      if (state.repair || firstUseState() || !state.selectedAgentId) return;
      const stick = shouldAutoScroll(isNearBottom());
      const key = item.id + ':live';
      let node = nodeByKey.get(key);
      const inserted = !node;
      if (!node) {
        node = renderMessage({ ...item.row, blocks: [] });
        node.dataset.projectionIds = JSON.stringify([item.id]);
        const tail = document.getElementById('thinking-indicator');
        transcript.insertBefore(node, tail || null);
        nodeByKey.set(key, node);
      }
      const root = node.querySelector('[data-live-blocks="true"]');
      if (root) applyPacedLiveBlocks(root, { kind: item.row.kind, replaceFrom: inserted ? 0 : patch.replaceFrom,
        blocks: inserted ? item.row.blocks : patch.blocks, flush: inserted });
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
      if (state.repair) {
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
      // v0.9.103 (the Owner, 2026-11-14): a render never moves what the person is reading. Pressing a card's button
      // (Grant access, Continue) leaves it focused; when the host's answer rebuilds that card, the browser drops the
      // focused node while the transcript is being refilled and the transcript jumped to its top.
      const keep = stick ? null : transcriptViewAnchor();
      // The render moves every item out of the transcript and back, which drops focus from a control inside it (audit
      // of aa947fd6, F1: the next Tab then went to the first reply's Copy and scrolled to the top).
      const focusKeep = agentChanged ? null : transcriptFocusAnchor();
      // v0.9.103 (6.2): a row of finished work from before the oldest kept message is not shown (beforeOldest).
      const items = coalesceReadToolRuns(projectedRows().filter(m => (!m.notice || !m.notice.hidden) && !m.beforeOldest));
      const seen = new Set();
      const ordered = [];
      let insertedNewNode = false;
      for (const m of items) {
        const key = itemKey(m);
        seen.add(key);
        let node;
        const cached = nodeByKey.get(key);
        if (m.live) {
          // Reuse the node owned by this projection identity while the accepted live block version advances.
          node = cached || renderMessage(m);
        } else {
          node = cached || renderMessage(m); // immutable items: reuse, never rebuild
        }
        if (m.live) {
          const root = node.querySelector('[data-live-blocks="true"]');
          if (root) applyPacedLiveBlocks(root, { kind: m.kind, replaceFrom: 0, blocks: m.blocks || [], flush: !cached });
        }
        if (!cached && !node.isConnected) insertedNewNode = true;
        nodeByKey.set(key, node);
        tagProjectedNode(node, m);
        ordered.push(node);
      }
      for (const key of Array.from(nodeByKey.keys())) {
        if (!seen.has(key)) nodeByKey.delete(key);
      }
      // Move the (reused or new) nodes into order in one pass; only brand-new items are constructed.
      const frag = document.createDocumentFragment();
      for (const n of ordered) frag.appendChild(n);
      transcript.replaceChildren(frag);

      const liveness = currentLiveness(items);
      if (liveness) {
        transcript.appendChild(livenessIndicator(liveness));
        insertedNewNode = true;
      } else if (!items.length) {
        const sel = selectedAgent();
        const solo = (state.agents || []).find((a) => a.role === 'solo');
        if (sel && sel.role === 'pm' && solo && solo.id !== sel.id) {
          transcript.appendChild(pmSoloHint(solo.id));
        } else {
          transcript.appendChild(empty('No messages with this agent yet.'));
        }
        insertedNewNode = true;
      }
      if (stick) {
        scheduleBottomSettle(insertedNewNode);
      } else if (keep) {
        restoreTranscriptView(keep);
      }
      restoreTranscriptFocus(focusKeep);
      syncLivenessClock();
    }

`;
