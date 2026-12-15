import type { CSSProperties } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ConnectionMode,
  ReactFlow,
  useOnViewportChange,
  useReactFlow,
} from "@xyflow/react";
import type { Viewport } from "@xyflow/react";
import { nodeTypes } from "./nodeTypes";
import type { DeviceNode } from "@/devices/reactFlowDeviceAdapter";
import type { DeviceId } from "@/types/map";
import { useMapStore } from "@/store/useMapStore";
import {
  useActiveDrawTool,
  useCurrentFloorId,
  useIsEditMode,
  useIsMultiSelectMode,
  useIsOverlayPanelOpen,
  useSelectedDeviceId,
} from "@/store/selectors";
import {
  useMapDocumentActions,
  useMapDocumentData,
  useMapDocumentReady,
} from "@/map-session/useMapDocument";
import { GRID_SIZE } from "@/lib/grid";
import { cn } from "@/lib/utils";
import { CableDraftLayer } from "@/canvas/components/CableDraftLayer";
import {
  CablePathLabels,
  useShownCablePaths,
} from "@/canvas/components/CablePathLayer";
import { edgeTypes } from "@/canvas/edges/CablePathEdge";
import { SeenSocketsContext, useFloorSeenSockets } from "@/canvas/seenSockets";
import {
  DetailedDevicesContext,
  DeviceGlyphStyles,
  createDetailedDevices,
} from "@/canvas/nodeTypes/overview";
import { BlockedSpots } from "@/canvas/components/BlockedSpots";
import { MapLabelsLayer } from "@/canvas/components/MapLabelsLayer";
import { EmptyFloorHint } from "@/canvas/components/EmptyFloorHint";
import { CanvasZoomControls } from "@/canvas/components/CanvasZoomControls";
import { DeviceNameTooltip } from "@/canvas/components/DeviceNameTooltip";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DeviceContextMenu } from "./DeviceContextMenu";
import {
  WallInteractionLayer,
  createWallPaneEventBridge,
} from "@/canvas/components/WallInteractionLayer";
import { useCanvasDeviceNodes } from "@/canvas/hooks/useCanvasDeviceNodes";
import { useCanvasDragState } from "@/canvas/hooks/useCanvasDragState";
import { useCanvasKeyboardShortcuts } from "@/canvas/hooks/useCanvasKeyboardShortcuts";
import { useFloorViewport } from "@/canvas/hooks/useFloorViewport";
import { FloorOverlayLayer } from "@/overlay/FloorOverlayLayer";
import { OverlayGizmo } from "@/overlay/OverlayGizmo";
import { OverlayPanel } from "@/overlay/OverlayPanel";
import { PlaceDevicePanel } from "@/panels/PlaceDevicePanel";
import {
  INVENTORY_DEVICE_MIME,
  usePlaceFromInventory,
} from "@/devices/usePlaceFromInventory";
import { toast } from "sonner";
import { OverlayVisibilityButton } from "@/overlay/OverlayVisibilityButton";
import {
  FLOW_CANVAS_BACKGROUND_COLOR,
  FLOW_CANVAS_BACKGROUND_DOT_SIZE,
  FLOW_CANVAS_HALO_SHADOWS,
  FLOW_CANVAS_MAX_ZOOM,
} from "@/lib/constants";

const SNAP_GRID: [number, number] = [GRID_SIZE, GRID_SIZE];
const PRO_OPTIONS = { hideAttribution: true };
// Devices are not reached by keyboard (ADR 0030); say so in French.
const ARIA_LABEL_CONFIG = {
  "node.a11yDescription.default":
    "Cliquez sur un équipement pour ouvrir sa fiche.",
  "node.a11yDescription.keyboardDisabled":
    "Cliquez sur un équipement pour ouvrir sa fiche.",
};
const ALL_MOUSE_PAN_BUTTONS = [0, 1, 2];
const RIGHT_MOUSE_PAN_BUTTON = [2];
const BACKGROUND_GRID_STEPS = [4, 2, 1] as const;
const BACKGROUND_COARSE_TO_MEDIUM_ZOOM = 0.4;
const BACKGROUND_MEDIUM_TO_FINE_ZOOM = 0.75;
const BACKGROUND_ZOOM_FADE_RANGE = 0.22;

type FlowCanvasBackgroundStyle = CSSProperties & {
  position: "absolute";
  width: "100%";
  height: "100%";
  top: 0;
  left: 0;
};

type FlowCanvasBackgroundLayerStyle = CSSProperties & {
  "--flow-canvas-background-color": string;
  "--flow-canvas-background-dot-radius": string;
  "--flow-canvas-background-gap": string;
  "--flow-canvas-background-position-x": string;
  "--flow-canvas-background-position-y": string;
};

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function smoothstep(edge0: number, edge1: number, value: number) {
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);

  return t * t * (3 - 2 * t);
}

function getFlowCanvasBackgroundLayerOpacity(
  step: (typeof BACKGROUND_GRID_STEPS)[number],
  zoom: number,
) {
  const mediumAmount = smoothstep(
    BACKGROUND_COARSE_TO_MEDIUM_ZOOM - BACKGROUND_ZOOM_FADE_RANGE / 2,
    BACKGROUND_COARSE_TO_MEDIUM_ZOOM + BACKGROUND_ZOOM_FADE_RANGE / 2,
    zoom,
  );
  const fineAmount = smoothstep(
    BACKGROUND_MEDIUM_TO_FINE_ZOOM - BACKGROUND_ZOOM_FADE_RANGE / 2,
    BACKGROUND_MEDIUM_TO_FINE_ZOOM + BACKGROUND_ZOOM_FADE_RANGE / 2,
    zoom,
  );

  if (step === 4) return 1 - mediumAmount;
  if (step === 2) return mediumAmount * (1 - fineAmount);

  return fineAmount;
}

const FLOW_CANVAS_BACKGROUND_STYLE: FlowCanvasBackgroundStyle = {
  position: "absolute",
  width: "100%",
  height: "100%",
  top: 0,
  left: 0,
};

const FLOW_CANVAS_BACKGROUND_LAYER_STYLES = BACKGROUND_GRID_STEPS.map(
  (step): FlowCanvasBackgroundLayerStyle => {
    const gap = GRID_SIZE * step;

    return {
      "--flow-canvas-background-color": FLOW_CANVAS_BACKGROUND_COLOR,
      "--flow-canvas-background-dot-radius": `${FLOW_CANVAS_BACKGROUND_DOT_SIZE / 2}px`,
      "--flow-canvas-background-gap": `${gap}px`,
      "--flow-canvas-background-position-x": `${-gap / 2}px`,
      "--flow-canvas-background-position-y": `${-gap / 2}px`,
      opacity: step === 1 ? 1 : 0,
    };
  },
);

function updateFlowCanvasBackgroundLayer(
  background: HTMLElement,
  { x, y, zoom }: Viewport,
  step: (typeof BACKGROUND_GRID_STEPS)[number],
  previousZoom: number | null,
) {
  const gap = GRID_SIZE * zoom * step;

  if (previousZoom !== zoom) {
    background.style.setProperty("--flow-canvas-background-gap", `${gap}px`);
    background.style.opacity = `${getFlowCanvasBackgroundLayerOpacity(
      step,
      zoom,
    )}`;
  }

  background.style.setProperty(
    "--flow-canvas-background-position-x",
    `${(x - gap / 2) % gap}px`,
  );
  background.style.setProperty(
    "--flow-canvas-background-position-y",
    `${(y - gap / 2) % gap}px`,
  );
}

function FlowCanvasBackground() {
  const backgroundRefs = useRef<Array<HTMLDivElement | null>>([]);
  const previousZoomRef = useRef<number | null>(null);
  const reactFlow = useReactFlow();

  const syncViewport = (viewport: Viewport) => {
    BACKGROUND_GRID_STEPS.forEach((step, index) => {
      const background = backgroundRefs.current[index];
      if (!background) return;

      updateFlowCanvasBackgroundLayer(
        background,
        viewport,
        step,
        previousZoomRef.current,
      );
    });
    previousZoomRef.current = viewport.zoom;
  };

  const setBackgroundRef = (
    index: number,
    background: HTMLDivElement | null,
  ) => {
    backgroundRefs.current[index] = background;
  };

  useOnViewportChange({
    onStart: syncViewport,
    onChange: syncViewport,
    onEnd: syncViewport,
  });

  useEffect(() => {
    const syncCurrentViewport = () => syncViewport(reactFlow.getViewport());

    syncCurrentViewport();
    const animationFrame = window.requestAnimationFrame(syncCurrentViewport);

    return () => window.cancelAnimationFrame(animationFrame);
  });

  return (
    <div
      className="react-flow__background flow-canvas-background"
      style={FLOW_CANVAS_BACKGROUND_STYLE}
    >
      {BACKGROUND_GRID_STEPS.map((step, index) => (
        <div
          key={step}
          ref={(background) => setBackgroundRef(index, background)}
          className="flow-canvas-background-layer"
          style={FLOW_CANVAS_BACKGROUND_LAYER_STYLES[index]}
        />
      ))}
    </div>
  );
}

export default function FlowCanvas() {
  const currentFloorId = useCurrentFloorId();
  const selectedDeviceId = useSelectedDeviceId();
  const isEditMode = useIsEditMode();
  const isMultiSelectMode = useIsMultiSelectMode();
  const activeDrawTool = useActiveDrawTool();
  const isOverlayPanelOpen = useIsOverlayPanelOpen();

  const selectDevice = useMapStore((s) => s.selectDevice);
  const setHoveredDevice = useMapStore((s) => s.setHoveredDevice);
  const setSelectedDevices = useMapStore((s) => s.setSelectedDevices);
  const selectedDeviceIdSet = useMapStore((s) => s.selectedDeviceIdSet);
  const reactFlow = useReactFlow();
  const contextTargetRef = useRef<DeviceId | null>(null);
  const [contextTargetId, setContextTargetId] = useState<DeviceId | null>(null);
  const [isContextMenuOpen, setIsContextMenuOpen] = useState(false);

  const { document } = useMapDocumentData();
  const isReady = useMapDocumentReady();
  const { commands } = useMapDocumentActions();
  const { devices, ports, walls } = document;
  const { updateDevicePosition, moveDevices, canMoveDevices, checkCollision } =
    commands;

  // While the calque panel is open, the canvas edits the calque, not devices.
  const canEditDevices =
    isEditMode && activeDrawTool === "device" && !isOverlayPanelOpen && isReady;
  const floorWalls = useMemo(
    () => walls.filter((wall) => wall.floorId === currentFloorId),
    [walls, currentFloorId],
  );

  const {
    nodes,
    blockedSpots,
    handleNodesChange,
    handleNodeClick,
    handleNodeMouseEnter,
    handleNodeMouseLeave,
  } = useCanvasDeviceNodes({
    devices,
    ports,
    currentFloorId,
    selectedDeviceId,
    selectedDeviceIdSet,
    isMultiSelectMode,
    activeDrawTool,
    canEditDevices,
    checkCollision,
    updateDevicePosition,
    moveDevices,
    canMoveDevices,
    selectDevice,
    setSelectedDevices,
    setHoveredDevice,
  });
  // Shift+drag draws a selection box without the « Sélection » mode (ADR
  // 0030); with a wall tool, the drag belongs to the tool.
  const boxSelectingRef = useRef(false);

  const {
    isCursorDragging,
    handleMoveStart,
    handleMoveEnd,
    handleNodeDragStart,
    handleNodeDragStop,
  } = useCanvasDragState();
  // Wall pointer interaction lives in WallInteractionLayer below; the shell
  // only hands ReactFlow these identity-stable bridge callbacks.
  const [paneBridge] = useState(createWallPaneEventBridge);

  const { fitViewport, minZoom } = useFloorViewport(reactFlow);
  const { zoomIn, zoomOut, fitFloor } = useCanvasKeyboardShortcuts({
    reactFlow,
    fitViewport,
  });
  const cablePaths = useShownCablePaths();
  // A device a shown path or a cable being drawn joins stays whole on a far
  // view (ADR 0043), so the cable finds its handles.
  const [detailedDevices] = useState(createDetailedDevices);
  const draftDeviceId = useMapStore((s) => s.cableDraft?.deviceId);
  useLayoutEffect(() => {
    detailedDevices.set(
      new Set([
        ...cablePaths.edges.flatMap((edge) => [edge.source, edge.target]),
        ...(draftDeviceId ? [draftDeviceId] : []),
      ]),
    );
  }, [detailedDevices, cablePaths.edges, draftDeviceId]);
  const { placeAtPointer } = usePlaceFromInventory();

  // A device dragged from the « Placer » panel lands where it is dropped (C2).
  // Only the map takes a drop: releasing over a panel above it places nothing.
  const isOverMap = (event: React.DragEvent) =>
    event.target instanceof Element &&
    event.target.closest(".react-flow") !== null;
  const handleDragOver = (event: React.DragEvent) => {
    if (!canEditDevices || !isOverMap(event)) return;
    if (!event.dataTransfer.types.includes(INVENTORY_DEVICE_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };
  const handleDrop = (event: React.DragEvent) => {
    const deviceId = event.dataTransfer.getData(INVENTORY_DEVICE_MIME);
    if (!deviceId || !canEditDevices || !isOverMap(event)) return;
    event.preventDefault();
    const failure = placeAtPointer(deviceId, {
      x: event.clientX,
      y: event.clientY,
    });
    if (failure) toast.error(failure);
  };
  const seenSockets = useFloorSeenSockets(document.floorId);

  const handleNodeContextMenu = (_: React.MouseEvent, node: DeviceNode) => {
    const deviceId = node.id as DeviceId;
    contextTargetRef.current = deviceId;
    setContextTargetId(deviceId);
    selectDevice(deviceId);
  };

  const handlePaneContextMenu = (event: React.MouseEvent | MouseEvent) => {
    contextTargetRef.current = null;
    setContextTargetId(null);
    paneBridge.onContextMenu(event);
  };

  const isWallDeleteTool = activeDrawTool === "wall-erase";
  // Every wall tool draws with the left button, so the map pans with the
  // right one while it is active (A14).
  const panOnDrag =
    isEditMode && activeDrawTool !== "device"
      ? RIGHT_MOUSE_PAN_BUTTON
      : ALL_MOUSE_PAN_BUTTONS;

  const editModeHaloColor = isWallDeleteTool
    ? FLOW_CANVAS_HALO_SHADOWS.erase
    : FLOW_CANVAS_HALO_SHADOWS.draw;
  const haloContextKey = `${isEditMode}:${activeDrawTool}`;
  const [previousHaloContextKey, setPreviousHaloContextKey] =
    useState(haloContextKey);
  const [lastVisibleHaloColor, setLastVisibleHaloColor] =
    useState(editModeHaloColor);

  if (previousHaloContextKey !== haloContextKey) {
    setPreviousHaloContextKey(haloContextKey);
    if (isEditMode) {
      setLastVisibleHaloColor(editModeHaloColor);
    }
  }

  const editModeHaloShadow = isEditMode
    ? editModeHaloColor
    : lastVisibleHaloColor;

  return (
    <div
      className="relative h-full w-full"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <ContextMenu
        open={isContextMenuOpen}
        onOpenChange={(nextOpen) =>
          setIsContextMenuOpen(nextOpen && contextTargetRef.current !== null)
        }
      >
        <ContextMenuTrigger
          render={<div className="h-full w-full" />}
          className="h-full w-full"
        >
          <SeenSocketsContext value={seenSockets}>
            <DetailedDevicesContext value={detailedDevices}>
              <ReactFlow<DeviceNode>
                nodes={nodes}
                edges={cablePaths.edges}
                edgeTypes={edgeTypes}
                // Cables join port handles whatever their type (ADR 0029); the
                // map draws them itself, so nothing connects through React Flow.
                connectionMode={ConnectionMode.Loose}
                nodesConnectable={false}
                edgesFocusable={false}
                onNodesChange={handleNodesChange}
                onNodeClick={handleNodeClick}
                onNodeMouseEnter={handleNodeMouseEnter}
                onNodeMouseLeave={handleNodeMouseLeave}
                onNodeDragStart={handleNodeDragStart}
                onNodeDragStop={handleNodeDragStop}
                onNodeContextMenu={handleNodeContextMenu}
                onSelectionStart={() => {
                  boxSelectingRef.current = true;
                }}
                onSelectionEnd={() => {
                  boxSelectingRef.current = false;
                }}
                onSelectionChange={({ nodes: selectedNodes }) => {
                  if (!isMultiSelectMode && !boxSelectingRef.current) return;
                  setSelectedDevices(
                    selectedNodes.map((node) => node.id as DeviceId),
                  );
                }}
                onPaneClick={paneBridge.onPaneClick}
                onPaneMouseMove={paneBridge.onPaneMouseMove}
                onPaneContextMenu={handlePaneContextMenu}
                onMoveStart={handleMoveStart}
                onMoveEnd={handleMoveEnd}
                nodeTypes={nodeTypes}
                // Only what is in view is rendered (ADR 0043): zoomed in on a
                // large floor, a few dozen devices instead of a thousand.
                onlyRenderVisibleElements
                snapToGrid={true}
                snapGrid={SNAP_GRID}
                minZoom={minZoom}
                maxZoom={FLOW_CANVAS_MAX_ZOOM}
                panOnDrag={
                  isMultiSelectMode ? RIGHT_MOUSE_PAN_BUTTON : panOnDrag
                }
                // The wheel zooms; arrow keys and Tab never reach the nodes, whose
                // own keyboard moves were never saved (ADR 0030).
                zoomOnScroll
                panOnScroll={false}
                disableKeyboardA11y
                nodesFocusable={false}
                selectionOnDrag={isMultiSelectMode}
                selectionKeyCode={canEditDevices ? "Shift" : null}
                multiSelectionKeyCode={null}
                deleteKeyCode={null}
                nodesDraggable={canEditDevices}
                className={cn(isCursorDragging && "canvas-cursor-grabbing")}
                // The app's own tokens colour the plan in both themes; React
                // Flow's dark theme would paint its pane over them.
                forceColorMode="light"
                // Cables stay under the devices they meet, selected or not.
                elevateEdgesOnSelect={false}
                proOptions={PRO_OPTIONS}
                ariaLabelConfig={ARIA_LABEL_CONFIG}
              >
                <FlowCanvasBackground />
                <FloorOverlayLayer />
                <OverlayGizmo />

                <WallInteractionLayer
                  bridge={paneBridge}
                  floorWalls={floorWalls}
                />
                <MapLabelsLayer />
                <CablePathLabels ends={cablePaths.ends} />
                <DeviceNameTooltip />
                <BlockedSpots spots={blockedSpots} />
                <CableDraftLayer />
              </ReactFlow>
            </DetailedDevicesContext>
          </SeenSocketsContext>
        </ContextMenuTrigger>
        {contextTargetId ? (
          <DeviceContextMenu deviceId={contextTargetId} />
        ) : null}
      </ContextMenu>

      <DeviceGlyphStyles />
      <CanvasZoomControls
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onCenterViewport={fitFloor}
      />
      {isReady ? <EmptyFloorHint /> : null}
      <OverlayVisibilityButton />
      <OverlayPanel />
      <PlaceDevicePanel />

      <div
        className={`pointer-events-none absolute inset-0 z-10 transition-opacity duration-300 ${
          isEditMode ? "opacity-100" : "opacity-0"
        }`}
        style={{
          boxShadow: editModeHaloShadow,
        }}
      />
    </div>
  );
}
