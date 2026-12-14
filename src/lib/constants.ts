// Shortcuts
// Long enough that Ctrl+wheel or Ctrl+Z never flashes the badges.
export const OVERLAY_VISIBILITY_DELAY_MS = 350;
export const OVERLAY_MODIFIER_KEY_BY_PLATFORM = {
  mac: "Meta",
  nonMac: "Control",
} as const;

// Shortcuts UI
export const SHORTCUT_GROUP_HEADER_WEIGHT = 1;
export const SHORTCUT_GROUP_GRID_COLUMN_COUNT = 2;

// Toolbar
export const TOOLBAR_ICON_SIZE_CLASS = "size-6";
export const UNDO_REDO_EVENT_NAME = "netplan:undo-redo";
export const UNDO_REDO_FLASH_DURATION_MS = 500;
export const TOOLBAR_WALL_COLOR_SELECTION_ENABLED = false;
// Flow canvas
export const FLOW_CANVAS_ZOOM_DURATION_MS = 200;
export const FLOW_CANVAS_RESET_DURATION_MS = 300;
export const FLOW_CANVAS_CENTER_DURATION_MS = 250;
// Quick but eased: the eye follows the camera to a located device.
export const FLOW_CANVAS_LOCATE_DURATION_MS = 350;
// A located device is shown at least this close, so it can be read.
export const FLOW_CANVAS_LOCATE_MIN_ZOOM = 0.8;
// The device drawer covers this much of the map's right edge (w-80).
export const DEVICE_DRAWER_WIDTH_PX = 320;
// Per side: React Flow 13 reads a bare number as pixels; this is the margin
// its former 0.2 gave, 0.2 / (2 × 1.2) of the view.
export const FLOW_CANVAS_FIT_VIEW_PADDING = "8.33%";
export const FLOW_CANVAS_MIN_ZOOM = 0.3;
export const FLOW_CANVAS_MAX_ZOOM = 2;
export const FLOW_CANVAS_BACKGROUND_DOT_SIZE = 2;
// A theme token, so the grid stays quiet in the dark theme too.
export const FLOW_CANVAS_BACKGROUND_COLOR = "var(--canvas-dot)";
export const FLOW_CANVAS_HALO_SHADOWS = {
  erase: "inset 0 0 50px 20px rgba(239, 68, 68, 0.32)",
  draw: "inset 0 0 50px 20px rgba(46, 126, 255, 0.3)",
} as const;
export const FLOW_CANVAS_PANE_HOVER_COLORS = {
  erase: {
    fill: "rgba(220, 38, 38, 0.22)",
    stroke: "rgba(220, 38, 38, 0.9)",
  },
  draw: {
    fill: "rgba(59, 130, 246, 0.16)",
    stroke: "rgba(59, 130, 246, 0.85)",
  },
} as const;
export const WALL_ERASER_MIN_SIZE = 1;
export const WALL_ERASER_MAX_SIZE = 5;
export const WALL_ERASER_DEFAULT_SIZE = WALL_ERASER_MIN_SIZE;
export const clampWallEraserSize = (size: number): number =>
  Math.min(
    WALL_ERASER_MAX_SIZE,
    Math.max(WALL_ERASER_MIN_SIZE, Math.round(size)),
  );
// Canvas devices
export const CANVAS_DEVICE_NEAREST_POSITION_MAX_RADIUS = 200;

// Responsive
export const MOBILE_BREAKPOINT = 768;

// Sidebar
export const SIDEBAR_COOKIE_NAME = "sidebar_state";
export const SIDEBAR_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;
export const SIDEBAR_WIDTH = "16rem";
export const SIDEBAR_WIDTH_MOBILE = "18rem";
export const SIDEBAR_WIDTH_ICON = "3rem";
