export const DEFAULT_AVATAR_STYLE = "robot";
export const DEFAULT_AVATAR_COLOR = "#f52845";

// Fixed vector presets are shared by the editor, renderer, and API validation.
export const AVATAR_STYLES = [
  {
    id: "robot",
    label: "机器人",
    path: "M18 17H46A10 10 0 0 1 56 27V46A10 10 0 0 1 46 56H18A10 10 0 0 1 8 46V27A10 10 0 0 1 18 17ZM29 17V10A5 5 0 1 1 35 10V17ZM5 29H8V45H5A3 3 0 0 1 2 42V32A3 3 0 0 1 5 29ZM56 29H59A3 3 0 0 1 62 32V42A3 3 0 0 1 59 45H56Z",
    eyesY: 28,
    smile: true,
  },
  {
    id: "circle",
    label: "圆圆",
    path: "M59 32A27 27 0 1 1 5 32A27 27 0 1 1 59 32Z",
    tilt: -15,
  },
  {
    id: "cloud",
    label: "云朵",
    path: "M18 52C3 52 0 35 10 28C7 15 23 6 33 14C44 4 60 16 55 28C68 39 57 55 44 52Z",
    tilt: -12,
  },
  {
    id: "square",
    label: "方块",
    path: "M15 7H49Q57 7 57 15V49Q57 57 49 57H15Q7 57 7 49V15Q7 7 15 7Z",
    tilt: -15,
  },
  {
    id: "spark",
    label: "星芒",
    path: "M32 3C39 3 40 21 44 23C48 26 62 26 62 33C62 40 47 40 43 44C39 48 39 61 32 61C25 61 24 47 20 43C16 39 2 40 2 33C2 26 17 25 21 22C25 18 25 3 32 3Z",
    tilt: -14,
  },
  {
    id: "clover",
    label: "四叶草",
    path: "M32 11C51 -5 70 20 53 33C69 52 44 69 32 54C15 69 -3 45 12 33C-4 16 19 -3 32 11Z",
    tilt: -12,
  },
  {
    id: "heart",
    label: "爱心",
    path: "M32 57C27 57 5 40 5 24C5 6 24 1 32 15C40 1 59 6 59 24C59 40 37 57 32 57Z",
    tilt: -12,
    eyesY: 24,
  },
  {
    id: "flower",
    label: "小花",
    path: "M32 4C40 4 42 11 42 14C55 7 63 19 54 29C67 35 60 50 49 48C49 62 33 65 28 53C18 63 5 53 11 43C-2 38 0 23 13 23C6 10 22 1 29 12C29 7 30 4 32 4Z",
    tilt: -10,
  },
  {
    id: "droplet",
    label: "水滴",
    path: "M32 3C38 3 43 13 51 23C68 45 53 61 32 61C11 61 -4 45 13 23C21 13 26 3 32 3Z",
    eyesY: 31,
  },
  {
    id: "capsule",
    label: "胶囊",
    path: "M23 12H41A20 20 0 0 1 41 52H23A20 20 0 0 1 23 12Z",
    tilt: -18,
  },
  {
    id: "triangle",
    label: "小山",
    path: "M27 7C30 2 35 3 39 9L59 43C64 52 60 57 50 58L14 59C3 59 0 53 6 43Z",
    tilt: -10,
    eyesY: 30,
  },
  {
    id: "pentagon",
    label: "小屋",
    path: "M27 5Q32 1 37 5L56 20Q61 23 59 29L51 53Q50 58 44 58H20Q14 58 13 53L5 29Q3 23 8 20Z",
    tilt: -10,
  },
  {
    id: "star",
    label: "星星",
    path: "M27 6Q32 -1 37 6L42 19L56 20Q65 21 59 29L49 39L53 53Q55 62 47 58L32 50L17 58Q9 62 11 53L15 39L5 29Q-1 21 8 20L22 19Z",
    tilt: -10,
  },
  {
    id: "hexagon",
    label: "六边形",
    path: "M20 5H44Q49 5 52 11L61 27Q64 32 61 37L52 53Q49 59 44 59H20Q15 59 12 53L3 37Q0 32 3 27L12 11Q15 5 20 5Z",
    tilt: -12,
  },
];

export const AVATAR_COLORS = [
  { value: "#252629", label: "墨黑" },
  { value: "#a56b3c", label: "栗棕" },
  { value: DEFAULT_AVATAR_COLOR, label: "红色" },
  { value: "#ff6b0b", label: "橙色" },
  { value: "#ef980a", label: "琥珀" },
  { value: "#12bd78", label: "绿色" },
  { value: "#16b4a6", label: "青色" },
  { value: "#2884f5", label: "蓝色" },
  { value: "#8d55f5", label: "紫色" },
  { value: "#ef36a0", label: "粉色" },
  { value: "#929496", label: "灰色" },
];

export function avatarPreset(style) {
  return (
    AVATAR_STYLES.find((preset) => preset.id === style) || AVATAR_STYLES[0]
  );
}
