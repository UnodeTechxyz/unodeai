/*---------------------------------------------------------------------------------------------
 *  UnodeAi - what a recovery reload from the team file keeps from this window's own roster
 *
 *  When the team file and the running team disagree, the team is reloaded from the file (AgentRosterEdits
 *  requireRecovery). The file is a project file. A member's media models and public search are not read from it,
 *  as restoreTeamDocument does not read them from a saved team: they come from this window's roster, the running
 *  member, or the saved one when that member is not running.
 *  - Since 0.9.102 an Off in either roster stays Off.
 *  - Since 0.9.111 (Owner, 2026-11-27) an explicit media model chosen here stays chosen. Until then the recovery kept
 *    only Off, so a choice the file did not hold fell back to the profile's default model, which may be another
 *    provider at another price.
 *  - A selection here that reads as neither Off, inherit nor a model is Off.
 *  A member this window does not know gets no media choice and no search setting from the file.
 *--------------------------------------------------------------------------------------------*/

import type { AgentConfig } from '../types';
import { parseMediaModel, type AgentMediaModels, type MediaSelection } from '../models/MediaModelSelection';

const FEATURES = ['imageGeneration', 'transcription'] as const;

/** A selection as this window holds it; anything that is not Off, inherit or a model reads as Off. */
function trustedSelection(value: unknown): MediaSelection | undefined {
  if (value === undefined) return undefined;
  if (value === 'off' || value === 'inherit') return value;
  return parseMediaModel(value) ?? 'off';
}

/** The file's members, with media models and public search taken from this window's saved and running rosters. */
export function overlayRecoveredMemberChoices(
  fileMembers: readonly AgentConfig[],
  saved: readonly AgentConfig[],
  running: readonly AgentConfig[],
): AgentConfig[] {
  return fileMembers.map(fileMember => {
    const { mediaModels: _untrustedMediaModels, publicSearch: _untrustedPublicSearch, ...member } = fileMember;
    const sources = [...saved, ...running].filter(candidate => candidate.id === member.id);
    if (sources.length === 0) return member;
    // The running member is this window's latest choice; the saved one speaks for a member that is not running.
    const latest = running.find(candidate => candidate.id === member.id) ?? saved.find(candidate => candidate.id === member.id)!;
    const mediaModels: AgentMediaModels = {};
    for (const feature of FEATURES) {
      const offSomewhere = sources.some(source => trustedSelection(source.mediaModels?.[feature]) === 'off');
      const selection = offSomewhere ? 'off' : trustedSelection(latest.mediaModels?.[feature]);
      if (selection !== undefined) mediaModels[feature] = selection === 'off' || selection === 'inherit' ? selection : { ...selection };
    }
    const searchOff = sources.some(source => source.publicSearch === 'off');
    const publicSearch = searchOff ? 'off' as const : latest.publicSearch;
    return {
      ...member,
      ...(member.disableNativeSubagents === true || sources.some(source => source.disableNativeSubagents === true) ? { disableNativeSubagents: true } : {}),
      ...(Object.keys(mediaModels).length ? { mediaModels } : {}),
      ...(publicSearch !== undefined ? { publicSearch } : {}),
    };
  });
}
