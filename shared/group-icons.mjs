export const DEFAULT_GROUP_ICON = "team";
export const GROUP_ICONS = [
  { id: "team", label: "团队协作", src: "/group-icons/team-v1.png" },
  { id: "website", label: "网站运营", src: "/group-icons/website-v1.png" },
  { id: "writing", label: "内容写作", src: "/group-icons/writing-v1.png" },
  { id: "research", label: "研究核对", src: "/group-icons/research-v1.png" },
  { id: "creative", label: "视觉创作", src: "/group-icons/creative-v1.png" },
  { id: "automation", label: "自动化", src: "/group-icons/automation-v1.png" },
];
export const groupIconPreset = (id) =>
  GROUP_ICONS.find((icon) => icon.id === id) || GROUP_ICONS[0];
