export interface FeatureFlags {
  hermesFallback: boolean;
  emailNotifications: boolean;
}

export interface AppConfiguration {
  featureFlags: FeatureFlags;
}

const parseBooleanFlag = (value: string | undefined, defaultValue: boolean): boolean => {
  if (value === undefined || value.trim() === '') {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return defaultValue;
};

export default (): AppConfiguration => ({
  featureFlags: {
    hermesFallback: parseBooleanFlag(process.env.FEATURE_HERMES_FALLBACK, false),
    emailNotifications: parseBooleanFlag(process.env.FEATURE_EMAIL_NOTIFICATIONS, false),
  },
});
