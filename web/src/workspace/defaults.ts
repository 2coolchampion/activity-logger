import {
  defaultKeymapConfig, defaultVerifierSpecs, WorkspaceKind, type WorkspaceTrait,
} from '@activity-logger/core/workspace';

export const keymap = '#keymap-config';
export const verifier = '#verifier-spec';
export const kinds: WorkspaceTrait[] = [verifier, ...WorkspaceKind.options];
export const defaults = defaultKeymapConfig;
export const specs = defaultVerifierSpecs;
