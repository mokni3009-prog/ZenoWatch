module.exports = ({ config }) => {
  const isFdroid = process.env.ZENO_WATCH_FDROID === "1";

  const android = { ...(config.android || {}) };

  if (isFdroid) {
    android.permissions = (android.permissions || []).filter(
      (permission) => permission !== "REQUEST_INSTALL_PACKAGES",
    );
  }

  return {
    ...config,
    android,
    extra: {
      ...(config.extra || {}),
      isFdroid,
    },
  };
};
