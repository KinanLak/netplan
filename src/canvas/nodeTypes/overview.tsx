import {
  createContext,
  memo,
  use,
  useEffect,
  useSyncExternalStore,
} from "react";
import { useUpdateNodeInternals, useViewportStore } from "@xyflow/react";
import type { ComponentType } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import {
  ComputerIcon,
  DeviceAccessIcon,
  PlugSocketIcon,
} from "@hugeicons/core-free-icons";
import type { IconSvgElement } from "@hugeicons/react";
import { SOCKET_HANDLE, STATUS_HANDLE } from "@/canvas/cablePaths";
import { useIsSocketSeen } from "@/canvas/seenSockets";
import { shownPorts } from "@/devices/portState";
import type { DeviceNodeData } from "@/devices/reactFlowDeviceAdapter";
import type { DeviceStatus, DeviceType } from "@/types/map";
import { CableHandle } from "./CableHandle";
import NetworkNode from "./NetworkNode";
import { areDeviceNodePropsEqual } from "./memo";

/**
 * Below this zoom a device's name and ports are a few pixels high, so the
 * map draws it as its outline (ADR 0043): a floor of a thousand devices
 * then opens and pans without stalling.
 */
export const OVERVIEW_ZOOM = 0.4;

const useIsOverview = () =>
  useViewportStore((state) => state.transform[2] < OVERVIEW_ZOOM);

/**
 * The devices the map draws whole whatever the zoom: those a shown cable
 * path or a cable being drawn joins, so the cable meets their handles where
 * the whole node has them. Each node reads only its own membership, so a
 * change re-renders the nodes that enter or leave.
 *
 * Also the nodes whose handles React Flow last measured on their outline.
 * It measures a node when it first appears or changes size, and an outline
 * is as large as the whole node: a node that leaves the view and comes back
 * whole keeps its outline's handles. Kept here, not in the node, which the
 * map unmounts out of view.
 */
export const createDetailedDevices = () => {
  let ids: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const measuredAsOutline = new Set<string>();
  return {
    has: (id: string) => ids.has(id),
    markMeasuredAsOutline: (id: string) => {
      measuredAsOutline.add(id);
    },
    /** Whether `id` was measured as an outline since; forgets it. */
    takeMeasuredAsOutline: (id: string) => measuredAsOutline.delete(id),
    set(next: ReadonlySet<string>) {
      if (next.size === ids.size && [...next].every((id) => ids.has(id))) {
        return;
      }
      ids = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export type DetailedDevices = ReturnType<typeof createDetailedDevices>;

export const DetailedDevicesContext = createContext<DetailedDevices | null>(
  null,
);

const NO_DETAILED: DetailedDevices = createDetailedDevices();

const useDetailedDevices = () => use(DetailedDevicesContext) ?? NO_DETAILED;

const useIsDetailed = (id: string) => {
  const detailed = useDetailedDevices();
  return useSyncExternalStore(
    detailed.subscribe,
    () => detailed.has(id),
    () => false,
  );
};

/**
 * A whole node whose handles were last measured on its outline asks React
 * Flow to measure them again once a cable joins it, not before: asking for
 * every node at once, as a zoom across `OVERVIEW_ZOOM` would, froze the map
 * for most of a second on a large floor.
 */
const useHandlesMeasuredWhenJoined = (
  id: string,
  isOutline: boolean,
  isJoined: boolean,
) => {
  const detailed = useDetailedDevices();
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => {
    if (isOutline) {
      detailed.markMeasuredAsOutline(id);
    } else if (isJoined && detailed.takeMeasuredAsOutline(id)) {
      updateNodeInternals(id);
    }
  }, [detailed, id, isOutline, isJoined, updateNodeInternals]);
};

type Look = {
  /** The device's status colours its border; a passive device has none. */
  live: boolean;
  surface: string;
  /** The type's icon, for the types whose whole node shows one. */
  glyph?: IconSvgElement;
  /** The handles of its whole node, which a cable path may name. */
  handles: (device: DeviceNodeData) => ReadonlyArray<string>;
};

const BAR = "bg-linear-to-b from-secondary to-secondary/80";
const NO_HANDLES = () => [];
const PORT_HANDLES = (device: DeviceNodeData) =>
  shownPorts(device.ports).map((port) => port.id);

const LOOKS: Record<DeviceType, Look> = {
  rack: { live: false, surface: BAR, handles: NO_HANDLES },
  switch: { live: true, surface: BAR, handles: PORT_HANDLES },
  pc: {
    live: true,
    surface: "bg-card",
    glyph: ComputerIcon,
    handles: () => [STATUS_HANDLE],
  },
  "wall-port": {
    live: false,
    surface: "bg-card",
    glyph: PlugSocketIcon,
    handles: () => [SOCKET_HANDLE],
  },
  "patch-panel": { live: false, surface: BAR, handles: PORT_HANDLES },
  endpoint: {
    live: true,
    surface: "bg-card",
    glyph: DeviceAccessIcon,
    handles: () => [STATUS_HANDLE],
  },
};

// A thicker line than the whole node's icon, which an outline draws larger
// and further away.
const GLYPH_STROKE_WIDTH = 2;

const glyphClass = (type: DeviceType) => `device-glyph-${type}`;

const svgUrlOf = (icon: IconSvgElement) => {
  const shapes = icon
    .map(([tag, attributes]) => {
      const pairs = Object.entries(attributes)
        .filter(([name]) => name !== "key")
        .map(([name, value]) => {
          const attribute = name.replace(
            /[A-Z]/g,
            (c) => `-${c.toLowerCase()}`,
          );
          const shown = name === "strokeWidth" ? GLYPH_STROKE_WIDTH : value;
          return `${attribute}="${String(shown)}"`;
        });
      return `<${tag} ${pairs.join(" ")}/>`;
    })
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">${shapes}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
};

const GLYPH_RULES = Object.entries(LOOKS)
  .flatMap(([type, { glyph }]) =>
    glyph
      ? [
          `.${glyphClass(type as DeviceType)}{--device-glyph:${svgUrlOf(glyph)}}`,
        ]
      : [],
  )
  .join("\n");

/**
 * Each type's icon as a mask image, once for the page: `.device-glyph`
 * (styles.css) paints it without an element of its own.
 */
export function DeviceGlyphStyles() {
  return (
    <style href="netplan-device-glyphs" precedence="default">
      {GLYPH_RULES}
    </style>
  );
}

const statusOf = (device: DeviceNodeData): DeviceStatus =>
  device.metadata.status ?? "unknown";

function DeviceOutline({
  type,
  id,
  device,
}: {
  type: DeviceType;
  id: string;
  device: DeviceNodeData;
}) {
  const look = LOOKS[type];
  const isSeen = useIsSocketSeen(id);
  return (
    <NetworkNode
      id={id}
      status={look.live ? statusOf(device) : null}
      width={device.size.width}
      height={device.size.height}
      outline
      className={
        look.glyph
          ? `${look.surface} device-glyph ${glyphClass(type)} ${
              type === "wall-port" && isSeen
                ? "text-up"
                : "text-muted-foreground"
            }`
          : look.surface
      }
    >
      {/* At its middle: a path that ends on a device out of view, which the
          map does not render, still has an end until it comes into view. */}
      {look.handles(device).map((handle) => (
        <CableHandle key={handle} id={handle} />
      ))}
    </NetworkNode>
  );
}

type DeviceNodeType = Node<DeviceNodeData>;

/**
 * A device's node: whole, or its outline on a far view (ADR 0043).
 */
export const withOverview = (
  type: DeviceType,
  Whole: ComponentType<NodeProps<DeviceNodeType>>,
) => {
  function DeviceNode(props: NodeProps<DeviceNodeType>) {
    const isOverview = useIsOverview();
    const isDetailed = useIsDetailed(props.id);
    const isOutline = isOverview && !isDetailed;
    useHandlesMeasuredWhenJoined(props.id, isOutline, isDetailed);
    return isOutline ? (
      <DeviceOutline type={type} id={props.id} device={props.data} />
    ) : (
      <Whole {...props} />
    );
  }
  return memo(DeviceNode, areDeviceNodePropsEqual);
};
