/** Fork defaults. The product name lives in manifest.json. See docs/customization.md. */
export const appearance: {
  navigation: "auto" | "horizontal" | "vertical";
  defaultView?: string;
  density: "compact" | "comfortable";
  showSettings: boolean;
  showOnboarding: boolean;
  showSpace: boolean;
} = {
  navigation: "auto",
  density: "comfortable",
  showSettings: true,
  showOnboarding: true,
  showSpace: true,
};
