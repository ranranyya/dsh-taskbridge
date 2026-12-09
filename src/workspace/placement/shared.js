// SharedPlacement: exact 1.9.6 direct-checkout strategy (T-SHARED zero regression).

import { captureDiff } from '../audit.js';

export class SharedPlacement {
  /**
   * @param {object} deps - `{ locks, runGit }`.
   */
  constructor(deps = {}) {
    this.mode = 'shared';
    this.deps = deps;
  }

  async prepare(task) {
    return {
      executionPath: task.sourcePath,
      facts: null,
    };
  }

  async seal() {
    return null;
  }

  async buildReviewDiff(record) {
    return await captureDiff(this.deps, record.executionPath ?? record.sourcePath, record.baseline);
  }

  async promote() {
    return {
      promotion: null,
      finalizeCleanup: async () => {},
    };
  }

  async release() {
    // Shared mode has no slot occupancy lease separate from WorkspaceLocks.
  }
}
