import { useCallback, useRef, useState } from "react";
import { View, type GestureResponderEvent } from "react-native";
import { type VaultGroup, type VaultListItem } from "@upriv/shared";
import type { VaultListSearchHandle } from "../VaultListSearch";

export function useVaultListState(listSearch: string, setListSearch: (text: string) => void) {
  const vaultListSearchRef = useRef<VaultListSearchHandle>(null);

  const blurVaultListSearchIfOutside = useCallback((event: GestureResponderEvent) => {
    const { pageX, pageY } = event.nativeEvent;
    vaultListSearchRef.current?.measureShellInWindow((x, y, width, height) => {
      if (width <= 0 || height <= 0) return;
      if (pageX < x || pageX > x + width || pageY < y || pageY > y + height) {
        vaultListSearchRef.current?.blur();
      }
    });
  }, []);

  const [vaults, setVaults] = useState<VaultListItem[]>([]);
  const [groups, setGroups] = useState<VaultGroup[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const draggingIdRef = useRef<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const dragOverIdRef = useRef<string | null>(null);
  const [dragPointer, setDragPointer] = useState<{ x: number; y: number } | null>(null);
  const [dragScrollLock, setDragScrollLock] = useState(false);
  const dropViewsRef = useRef(new Map<string, View>());
  const dropRectsRef = useRef(new Map<string, { x: number; y: number; w: number; h: number }>());

  return {
    listSearch,
    setListSearch,
    vaultListSearchRef,
    blurVaultListSearchIfOutside,
    vaults,
    setVaults,
    groups,
    setGroups,
    refreshing,
    setRefreshing,
    draggingId,
    setDraggingId,
    draggingIdRef,
    dragOverId,
    setDragOverId,
    dragOverIdRef,
    dragPointer,
    setDragPointer,
    dragScrollLock,
    setDragScrollLock,
    dropViewsRef,
    dropRectsRef,
  };
}
