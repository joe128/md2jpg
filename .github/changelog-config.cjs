module.exports = {
  preset: {
    name: 'conventionalcommits'
  },
  recommendedBumpOpts: {
    whatBump: (commits) => {
      return {
        level: 'patch' === 'major' ? 0 : 'patch' === 'minor' ? 1 : 2,
        reason: 'Manually chosen release type (or security patch): patch'
      };
    }
  }
};
