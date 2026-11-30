import { HotTable } from "@handsontable/react-wrapper";
import { registerAllModules } from "handsontable/registry";
import { textRenderer } from "handsontable/renderers";
import "handsontable/styles/handsontable.min.css";
import "handsontable/styles/ht-theme-main.min.css";
import { Search, X } from "lucide-react";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDispatch, useSelector } from "react-redux";
import * as XLSX from "xlsx";
import { useModalShortcuts } from "../hooks/useEscapeKey";
import useSyncProgress from "../hooks/useSyncProgress";
import {
  fetchOrderEditRange,
  getEditRangeStartDate,
} from "../store/orderEditRangeSlice";
import { fetchOrderTypesMap } from "../store/orderTypeSlice";
import {
  createGenerateId,
  fetchOrderOptions,
  fetchOrdersAdmin,
  importOrderFiles,
  postOrderFiles,
  postSyncOrder,
  setOrderSearch,
  updateFinanceOrderCheck,
  updateOrderFiles,
} from "../store/usersSlice";
import {
  CHECKBOX_FIELDS,
  getColumnsOfSheet,
  DOCUMENT_PERMISSIONS,
  FLAT_VALUE_FIELDS,
  flattenOrderValues,
  formatNumberCell,
  getFieldChecked,
  getFieldHighlight,
  getFieldValue,
  getIsAdmin,
  setCheckboxChangeHandler,
} from "../utils/constant";
import { refreshNotifications } from "../utils/notificationsApi";
import EditOrderDetailModal from "./EditOrderDetailModal";
import ExportOrdersPdf from "./ExportOrdersPdf";
import ExportProgressModal, {
  EXPORT_SLICE_MS,
  ExportCancelledError,
  yieldToBrowser,
} from "./ExportProgressModal";
import OrderDetailModal from "./OrderDetailModal";
import NewProformaButton from "./NewProformaButton";
import OrderDocumentModal from "./OrderDocumentModal";
import SyncProgressModal from "./SyncProgressModal";

registerAllModules();

// The React wrapper calls updateSettings with every prop each time HotTable
// renders, which re-initialises plugins and redraws the whole grid. Memoizing
// it keeps unrelated state (search box, find bar, selection summary, modals)
// from touching the grid — so every prop passed to it must stay stable.
const MemoHotTable = React.memo(
  React.forwardRef((props, ref) => <HotTable ref={ref} {...props} />),
);

const HOT_STYLE = { zIndex: 10 };

// More changed rows than this and the grid is reloaded instead of patched
const MAX_PATCHED_ROWS = 20;

const stopHeaderMouseDown = (event, coords) => {
  if (coords.row === -1) event.stopImmediatePropagation();
};

// Clicking outside the sheet clears the selection, except inside HOT's
// own menus (context / filter dropdowns) and the Find bar
const outsideClickDeselects = (target) =>
  !target?.closest?.(
    ".htContextMenu, .htDropdownMenu, .htFiltersConditionsMenu, .htMenu, [data-keep-selection]",
  );

// ========== Column widths ==========
// Replaces autoColumnSize, which measured cells in the DOM across every row on
// each data load. Here only the few longest values per column (by character
// count) are measured, on a canvas with the grid's font.
const CELL_FONT =
  '14px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'; // ht-theme-main
const HEADER_FONT = `700 ${CELL_FONT}`;
const CELL_PADDING_PX = 18; // td padding + border + a little slack
const HEADER_EXTRA_PX = 38; // th padding + dropdown menu button
const CHECKBOX_WIDTH_PX = 20;
const MIN_COL_WIDTH = 60;
const MAX_COL_WIDTH = 320;
const MEASURED_PER_COLUMN = 5;

let measureContext = null;
const measureText = (text, font) => {
  measureContext ??= document.createElement("canvas").getContext("2d");
  measureContext.font = font;
  return measureContext.measureText(text).width;
};

// Length of a number as formatNumberCell shows it: "-1,234,567.89"
const formattedNumberLength = (raw, decimals) => {
  const num = Number(String(raw).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(num)) return String(raw).length;
  const digits = String(Math.trunc(Math.abs(num))).length;
  return (
    digits +
    Math.floor((digits - 1) / 3) +
    (decimals ? decimals + 1 : 0) +
    (num < 0 ? 1 : 0)
  );
};

const estimateColumnWidths = (orders, hotColumns) =>
  hotColumns.map((column) => {
    if (column.width) return column.width;
    const key = column.data;
    const headerWidth =
      measureText(String(column.title || ""), HEADER_FONT) + HEADER_EXTRA_PX;
    const isDate = DATE_COLUMNS.includes(key);
    const isNumber = NUMERIC_COLUMNS.includes(key);
    const decimals = key === "Qty" ? 0 : 2;

    // The longest values by character count, as [length, raw] pairs
    let candidates = [];
    if (isDate) {
      candidates = [[10, "00/00/0000"]]; // MM/DD/YYYY
    } else {
      for (let i = 0; i < orders.length; i++) {
        const value = orders[i]?.[key];
        const raw = value && typeof value === "object" ? value.value : value;
        if (raw === null || raw === undefined || raw === "") continue;
        const length = isNumber
          ? formattedNumberLength(raw, decimals)
          : String(raw).length;
        if (
          candidates.length === MEASURED_PER_COLUMN &&
          length <= candidates[candidates.length - 1][0]
        )
          continue;
        candidates.push([length, raw]);
        candidates.sort((a, b) => b[0] - a[0]);
        candidates.length = Math.min(candidates.length, MEASURED_PER_COLUMN);
      }
    }

    const longestText = candidates.reduce((widest, [, raw]) => {
      const text = isNumber ? formatNumberCell(raw, decimals) : String(raw);
      return Math.max(widest, measureText(text, CELL_FONT));
    }, 0);

    const cellWidth =
      longestText +
      CELL_PADDING_PX +
      (CHECKBOX_FIELDS.includes(key) ? CHECKBOX_WIDTH_PX : 0);
    return Math.ceil(
      Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, headerWidth, cellWidth)),
    );
  });

// ========== Excel-style filter setup ==========
// Handsontable's filters read each cell through the column's `valueGetter`, so
// we hand them plain numbers / ISO dates while the renderers keep showing the
// original source value.
const DATE_COLUMNS = ["Charged Date", "Order Date", "Refund Date"];
const NUMERIC_COLUMNS = [
  ...FLAT_VALUE_FIELDS,
  "Qty",
  "Gross Profit",
  "Gross Profit-4%",
];

const pad2 = (n) => String(n).padStart(2, "0");

// "MM/DD/YYYY" (or "YYYY-MM-DD") → "YYYY-MM-DD", which the date conditions expect
const toISODate = (value) => {
  const str = String(value ?? "").trim();
  let m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${pad2(m[1])}-${pad2(m[2])}`;
  m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  return str;
};

// "YYYY-MM-DD" → "MM/DD/YYYY" for the filter value list
const isoToDisplayDate = (value) => {
  const m = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : value;
};

const toFilterNumber = (value) => {
  const raw = value && typeof value === "object" ? value.value : value;
  if (raw === "" || raw === null || raw === undefined) return "";
  const num = Number(String(raw).replace(/[$,\s]/g, ""));
  return Number.isFinite(num) ? num : raw;
};

// Number cells show the source value with thousand separators (Qty keeps whole numbers)
function numberTextRenderer(
  instance,
  td,
  row,
  col,
  prop,
  value,
  cellProperties,
) {
  // getSourceDataAtCell, not getSourceDataAtRow: the latter copies the whole row
  const source = instance.getSourceDataAtCell(instance.toPhysicalRow(row), col);
  const raw = source && typeof source === "object" ? source.value : source;
  const text =
    prop === "Qty" ? formatNumberCell(raw, 0) : formatNumberCell(raw);
  textRenderer(instance, td, row, col, prop, text, cellProperties);
}

// Date cells hold ISO values in the grid (see toTableRow) but show MM/DD/YYYY
function usDateRenderer(instance, td, row, col, prop, value, cellProperties) {
  const raw = instance.getSourceDataAtCell(instance.toPhysicalRow(row), col);
  textRenderer(
    instance,
    td,
    row,
    col,
    prop,
    isoToDisplayDate(raw ?? ""),
    cellProperties,
  );
}

// The sheet shows only these Order Statuses; any other (Shipped, Awaiting
// Payment, …) shows as empty. Compared ignoring case, spaces and dashes, so
// "Intransit", "In Transit" and "in-transit" all count. Display only: the
// order itself (and the Edit form) keeps its real status.
const SHEET_ORDER_STATUSES = new Set([
  "cancelled",
  "canceled",
  "intransit",
  "delivered",
  "incomplete",
]);
const toSheetOrderStatus = (status) =>
  SHEET_ORDER_STATUSES.has(
    String(status ?? "")
      .toLowerCase()
      .replace(/[\s_-]/g, ""),
  )
    ? status
    : "";

// The "intl-date" type expects ISO dates in the data itself, so the grid gets
// a shallow copy of each order with its dates converted.
const toTableRow = (order) => {
  const row = { ...order };
  DATE_COLUMNS.forEach((key) => {
    if (row[key]) row[key] = toISODate(row[key]);
  });
  row["Order Status"] = toSheetOrderStatus(row["Order Status"]);
  return row;
};

// Columns that get a thicker right-side divider in the grid
const RIGHT_BORDER_COLUMNS = new Set([
  "Order#",
  "Sales Agent",
  "Reasons (IF any)",
  "Custom Duties",
  "Gross Profit-4%",
  "Tax",
  "Vendor Tax",
]);

const toHotColumn = (column) => {
  if (DATE_COLUMNS.includes(column.data)) {
    return {
      ...column,
      type: "intl-date",
      renderer: column.renderer || usDateRenderer,
      // Used by the "Filter by value" list; shows the ISO value as MM/DD/YYYY
      valueFormatter: (value) => isoToDisplayDate(value),
    };
  }
  if (NUMERIC_COLUMNS.includes(column.data)) {
    return {
      ...column,
      type: "numeric",
      valueGetter: toFilterNumber,
      renderer: column.renderer || numberTextRenderer,
    };
  }
  return column;
};
// Built once per role; the component picks one from the signed-in user
const ALL_HOT_COLUMNS = getColumnsOfSheet(false).map(toHotColumn);
const FINANCE_HOT_COLUMNS = getColumnsOfSheet(true).map(toHotColumn);
// The grid's own columns, so helpers outside the component match what it shows
const gridColumns = (hot) => hot.getSettings().columns || [];

// ========== Excel-style Find (Ctrl+F) ==========
// Match against the text the cell shows: money objects → their value, ISO dates → MM/DD/YYYY
const toSearchText = (value) => {
  const raw = value && typeof value === "object" ? value.value : value;
  if (raw === null || raw === undefined) return "";
  return String(isoToDisplayDate(String(raw)));
};

const cellMatchesQuery = (value, query, { matchCase, wholeCell }) => {
  let text = toSearchText(value);
  // Number cells show thousand separators; let "1,234" find the stored 1234
  let needle = /^[\d,.\-\s$]+$/.test(query) ? query.replace(/,/g, "") : query;
  if (!matchCase) {
    text = text.toLocaleLowerCase();
    needle = needle.toLocaleLowerCase();
  }
  return wholeCell ? text === needle : text.includes(needle);
};

const getMenuColumn = (hot) => hot.getSelectedRangeLast()?.highlight?.col ?? -1;

const getSortLabels = (hot) => {
  const type = gridColumns(hot)[hot.toPhysicalColumn(getMenuColumn(hot))]
    ?.type;
  if (type === "numeric")
    return ["Sort Smallest to Largest", "Sort Largest to Smallest"];
  if (type === "intl-date")
    return ["Sort Oldest to Newest", "Sort Newest to Oldest"];
  return ["Sort A to Z", "Sort Z to A"];
};

const sortMenuColumn = (hot, sortOrder) => {
  const column = getMenuColumn(hot);
  if (column < 0) return;
  hot.getPlugin("columnSorting").sort({ column, sortOrder });
};

const columnHasFilter = (hot, visualColumn) => {
  try {
    return Boolean(
      hot
        .getPlugin("filters")
        .conditionCollection?.hasConditions(hot.toPhysicalColumn(visualColumn)),
    );
  } catch {
    return false;
  }
};

// ========== Excel-style Number Filters (Top 10 / Above / Below Average) ==========
// Handsontable has no such conditions, so each one is turned into a plain
// numeric condition (gte / gt / lt) on a threshold worked out from the column.
const isNumericMenuColumn = (hot) =>
  gridColumns(hot)[hot.toPhysicalColumn(getMenuColumn(hot))]?.type ===
  "numeric";

const getColumnNumbers = (hot, visualColumn) =>
  hot
    .getPlugin("filters")
    .getDataMapAtColumn(hot.toPhysicalColumn(visualColumn))
    .map(({ value }) => value)
    .filter((value) => typeof value === "number" && Number.isFinite(value));

const applyNumberFilter = (hot, kind) => {
  const column = getMenuColumn(hot);
  if (column < 0) return;
  const numbers = getColumnNumbers(hot, column);
  if (!numbers.length) return;

  let condition;
  if (kind === "top10") {
    const input = window.prompt("Show the top how many items?", "10");
    if (input === null) return;
    const count = Math.max(1, Math.floor(Number(input)) || 10);
    const sorted = [...numbers].sort((a, b) => b - a);
    // Like Excel, ties with the last value are kept
    condition = ["gte", sorted[Math.min(count, sorted.length) - 1]];
  } else {
    const average = numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
    condition = [kind === "above" ? "gt" : "lt", average];
  }

  const filters = hot.getPlugin("filters");
  filters.removeConditions(column);
  filters.addCondition(column, condition[0], [condition[1]]);
  filters.filter();
};

const formatCurrency = (value) => {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(value);
};

const resolveCellColor = (order, column) => {
  if (!order || !column) return "";

  const getColor = (key) => String(order[key]?.colorCode || "").trim();
  const isOn = (key) =>
    getFieldHighlight(order[key]) || getFieldChecked(order[key]);

  const priceGroup = ["Price", "Shipping", "Tax"];
  const cardGroup = ["Cost", "Vendor Shipping", "Vendor Tax"];
  const costGroup = [
    "Courier Charges",
    "Sales Tax",
    "Warehouse Charges",
    "Custom Duties",
  ];

  if (priceGroup.includes(column) && isOn(column)) return getColor(column);
  if (cardGroup.includes(column) && isOn(column)) return getColor(column);
  if (costGroup.includes(column) && isOn(column)) return getColor(column);
  if (column === "CC/Paypal 4%" && isOn(column)) return getColor(column);

  if (column === "Total Price") return getColor("Total Price");
  if (column === "Card Payment") return getColor("Card Payment");
  if (column === "Total Cost") return getColor("Total Cost");
  if (column === "Total Cost+4%") return getColor("Total Cost+4%");

  return "";
};

// Incomplete orders (by status or order type) get no row actions at all:
// no Edit, part order (PO), RMA or documents
const isIncompleteOrder = (order) =>
  String(order?.["Order Status"] || "")
    .trim()
    .toLowerCase() === "incomplete" ||
  String(order?.order_type || "")
    .trim()
    .toLowerCase() === "incomplete";

// Proforma Invoice / Packing Slip / Purchase Order are not offered for
// cancelled orders, RMAs or incomplete orders
const canGenerateDocuments = (order) => {
  if (!order) return false;
  if (isIncompleteOrder(order)) return false;
  const type = String(order.order_type || "").toLowerCase();
  const status = String(order["Order Status"] || "")
    .trim()
    .toLowerCase();
  return type !== "rma" && status !== "cancelled" && status !== "canceled";
};

const DOCUMENT_ACTIONS = ["proforma", "packing", "po"];

// Keyboard shortcuts for the row actions (right-click menu items) on the
// selected row
const ROW_ACTION_SHORTCUT_LABELS = {
  edit: "Ctrl+E",
  rma: "Ctrl+M",
  part: "Alt+P",
  proforma: "Ctrl+I",
  packing: "F4",
  po: "F2",
};

const getRowActionForKey = (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && !e.altKey && !e.shiftKey) {
    const key = e.key.toLowerCase();
    if (key === "e") return "edit";
    if (key === "m") return "rma";
    if (key === "i") return "proforma";
    return null;
  }
  // e.code: on a Mac, Option+P types "π"
  if (e.altKey && !ctrl && !e.shiftKey && e.code === "KeyP") return "part";
  if (!ctrl && !e.altKey && !e.shiftKey) {
    if (e.key === "F2") return "po";
    if (e.key === "F4") return "packing";
  }
  return null;
};

// Context menu item text with its shortcut, e.g. "Edit (Ctrl+E)". Plain
// text: the grid has no HTML sanitizer configured
const menuLabel = (label, shortcut) =>
  shortcut ? `${label} (${shortcut})` : label;

// isActive: false while the sheet stays mounted but hidden behind another tab
const FOCUS_HIGHLIGHT_MS = 8000;

// focusOrderNo: Order# to reveal and highlight; onFocusHandled runs once it is
function OrderListTable({
  Orders,
  isActive = true,
  focusOrderNo = null,
  onFocusHandled,
}) {
  const dispatch = useDispatch();
  const hotRef = useRef(null);
  const isRightClickRef = useRef(false);
  const expandingRef = useRef(false);
  // No deep copy (structuredClone took ~230ms for 6k+ orders): orders are only
  // ever replaced, never mutated, and the grid gets its own row copies
  const [tableOrders, setTableOrders] = useState(() => Orders || []);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const { orderloading, syncLoading, orderCheckLoading, orderSearch } =
    useSelector((state) => state.users);
  // Search box text; the API search runs once typing pauses
  const [searchInput, setSearchInput] = useState(orderSearch || "");
  const searchDebounceRef = useRef(null);
  const { storeId, user: authUser } = useSelector((state) => state.auth);
  const { user } = useSelector((state) => state?.auth);
  // Columns follow the signed-in user, so logging in as Finance after
  // another account hides Finance's columns without a reload
  const isFinanceUser = user?.role_id === 3;
  const columnsOfSheet = getColumnsOfSheet(isFinanceUser);
  const hotColumns = isFinanceUser ? FINANCE_HOT_COLUMNS : ALL_HOT_COLUMNS;
  const { userPermissions } = useSelector((state) => state?.permissions);
  const permissions = userPermissions || [];
  const { orderTypesMap } = useSelector((state) => state.orderTypes);
  const { month: editRangeMonth } = useSelector(
    (state) => state.orderEditRange,
  );
  const editRangeStart = getEditRangeStartDate(editRangeMonth);
  const [isFullScreen, setIsFullScreen] = useState(false);
  // Excel export progress: null = idle; otherwise { message, progress }
  const [excelExport, setExcelExport] = useState(null);
  // Bumped on every start/cancel; a run whose id is stale stops at its next pause
  const excelRunIdRef = useRef(0);
  // BigCommerce sync: progress polling + cancel while a sync runs
  const syncStoreName = storeId?.name?.toLowerCase();
  const {
    progress: syncProgress,
    result: syncResult,
    cancelling: syncCancelling,
    begin: beginSyncProgress,
    end: endSyncProgress,
    cancel: cancelSync,
    clearResult: clearSyncResult,
  } = useSyncProgress(syncStoreName, () =>
    // A sync started elsewhere (another tab or user) finished: load the new orders
    dispatch(fetchOrdersAdmin(storeId?.id)),
  );
  const syncBusy = Boolean(syncLoading || syncProgress);
  // Hidden ("Run in background") while the sync keeps going; the button reopens it
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const showSyncModal = syncModalOpen && Boolean(syncProgress || syncResult);
  const closeSyncModal = () => {
    setSyncModalOpen(false);
    clearSyncResult();
  };
  const cancelExcelExport = () => {
    excelRunIdRef.current += 1;
    setExcelExport(null);
  };
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [isRMAMode, setIsRMAMode] = useState(false);
  const [isCreatePartMode, setIsCreatePartMode] = useState(false);
  // Order# of the order a new part order / RMA is being created from
  const [parentOrderId, setParentOrderId] = useState(null);
  const [isAddMode, setIsAddMode] = useState(false);
  // Proforma Invoice / Packing Slip / Purchase Order form: { type, order } or null
  const [documentRequest, setDocumentRequest] = useState(null);
  const [orderTypeFilter, setOrderTypeFilter] = useState("all");
  // Rows left visible by the column filters (null = no column filter active)
  const [visibleOrders, setVisibleOrders] = useState(null);
  // Columns with a filter applied (drives the "Clear filters" button)
  const [columnFilterCount, setColumnFilterCount] = useState(0);
  // Bumped whenever sorting/filtering changes which cell sits where
  const [gridVersion, setGridVersion] = useState(0);
  // Find bar (Ctrl+F)
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchCase, setFindMatchCase] = useState(false);
  const [findWholeCell, setFindWholeCell] = useState(false);
  const [findResults, setFindResults] = useState([]); // [{ row, col }] visual coords, row-major
  const [findPosition, setFindPosition] = useState(0); // 1-based index of the current match, 0 = none
  const findInputRef = useRef(null);
  // Read by afterRenderer to highlight cells: "physicalRow:col" keys
  const findHighlightRef = useRef({ matches: new Set(), current: "" });
  // Read by afterRenderer: the Order# of the row opened from a notification
  const focusHighlightRef = useRef(null);
  const focusHighlightTimerRef = useRef(null);
  const [selectionSummary, setSelectionSummary] = useState({
    sum: 0,
    count: 0,
    avg: 0,
    visible: false,
  });
  const roleId = user?.role_id;
  // 5 = Operation (CC/Paypal 4% checkbox only)
  const permissionOfSaveBtn = [1, 2, 3, 5].includes(roleId);
  const hasPermission = (slug) => {
    // Super Admin / Admin → full access
    if (roleId === 1 || roleId === 2) return true;
    return permissions?.some((p) => p.slug === slug);
  };
  const isAdminRole = roleId === 1 || roleId === 2;

  // Orders dated before the admin-set start month are locked for non-admins
  const isOrderEditLocked = (order) => {
    if (isAdminRole || !editRangeStart) return false;
    const orderDate = toISODate(order?.["Order Date"]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) return false;
    return orderDate < editRangeStart;
  };

  const runOrderSearch = (value) => {
    clearTimeout(searchDebounceRef.current);
    const next = value.trim();
    if (next === (orderSearch || "").trim()) return;
    dispatch(setOrderSearch(next));
    dispatch(fetchOrdersAdmin(storeId?.id));
  };

  const handleSearchChange = (value) => {
    setSearchInput(value);
    clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => runOrderSearch(value), 500);
  };

  useEffect(() => () => clearTimeout(searchDebounceRef.current), []);

  useEffect(() => {
    dispatch(fetchOrderEditRange());
  }, [dispatch, storeId?.id]);

  useEffect(() => {
    setTableOrders(Orders || []);
  }, [Orders]);

  // While hidden the grid has no size and must not take keyboard input
  // (arrow keys / Ctrl+C on the Dashboard); when shown again, re-measure it
  useEffect(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;
    if (isActive) {
      hot.refreshDimensions();
    } else {
      hot.deselectCell();
      hot.unlisten();
    }
  }, [isActive]);

  useEffect(() => {
    setCheckboxChangeHandler((orderId, fieldName, nextField) => {
      setTableOrders((prev) =>
        prev.map((order) => {
          if (String(order["Order#"]) !== String(orderId)) return order;

          const next = { ...order, [fieldName]: nextField };

          const priceGroupOn = ["Price", "Shipping", "Tax"].some(
            (key) => getFieldHighlight(next[key]) || getFieldChecked(next[key]),
          );

          next["Total Price"] = {
            value: getFieldValue(next["Total Price"]) || 0,
            isTrue: getFieldChecked(next["Total Price"]),
            isHighlight: priceGroupOn,
            colorCode: next["Total Price"]?.colorCode || "",
          };

          return next;
        }),
      );
    });

    return () => setCheckboxChangeHandler(null);
  }, []);

  const filteredOrders = useMemo(() => {
    if (!tableOrders) return [];

    if (orderTypeFilter === "all") return tableOrders;

    return tableOrders.filter((order) => {
      const type = String(order.order_type || "").toLowerCase();
      const status = String(order?.["Order Status"] || "").toLowerCase();
      if (orderTypeFilter === "cancelled") return status === "cancelled";
      if (orderTypeFilter === "delivered") return status === "delivered";
      if (orderTypeFilter === "incomplete")
        return status === "incomplete" || type === "incomplete";
      return type === orderTypeFilter;
    });
  }, [tableOrders, orderTypeFilter]);

  // What the grid holds: the row objects last passed to updateData (the grid
  // keeps them by reference) and the orders they were made from
  const gridDataRef = useRef([]);
  const gridOrdersRef = useRef(null);
  // The grid instance that holds gridDataRef; a new instance (StrictMode
  // re-mount, wrapper re-init) starts empty and must get every row again
  const gridInstanceRef = useRef(null);

  // ---------- Saved-row selection ----------
  // After a save the whole sheet reloads, so the rows the user just saved are
  // selected (whole row, like clicking its S.no) and scrolled to once the new
  // data lands. They stay selected until the user selects something else.
  // pendingSelectIdsRef holds their Order#s until then.
  const pendingSelectIdsRef = useRef(null);

  const selectSavedRows = (hot) => {
    const ids = pendingSelectIdsRef.current;
    if (!ids?.length) return;
    pendingSelectIdsRef.current = null;

    const wanted = new Set(ids.map(String));
    const rows = [];
    gridDataRef.current.forEach((row, physicalRow) => {
      if (!wanted.has(String(row?.["Order#"]))) return;
      const visualRow = hot.toVisualRow(physicalRow);
      // Rows hidden by a filter can't be selected
      if (visualRow != null && visualRow >= 0) rows.push(visualRow);
    });
    if (!rows.length) return;
    rows.sort((a, b) => a - b);

    const lastCol = hot.countCols() - 1;
    hot.selectCells(rows.map((row) => [row, 0, row, lastCol]));
    // A few rows above the first one stay in view for context
    hot.scrollViewportTo(Math.max(0, rows[0] - 3));
  };

  const syncVisibleOrders = useCallback(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;

    if (hot.countRows() === hot.countSourceRows()) {
      setVisibleOrders(null);
      return;
    }

    // Our own row objects, not getSourceDataAtRow: that copies each row, which
    // was slow over thousands of rows and never matched the identity check below
    const gridData = gridDataRef.current;
    const rows = [];
    for (let row = 0; row < hot.countRows(); row++) {
      const order = gridData[hot.toPhysicalRow(row)];
      if (order) rows.push(order);
    }
    // Keep the same array when nothing changed so we don't re-render in a loop
    setVisibleOrders((prev) =>
      prev &&
      prev.length === rows.length &&
      prev.every((order, i) => order === rows[i])
        ? prev
        : rows,
    );
  }, []);

  // Remember the user's filter & sort so they survive plugin re-initialisation
  const tableStateRef = useRef({ conditions: [], sort: [] });

  const handleAfterFilter = useCallback(() => {
    const hot = hotRef.current?.hotInstance;
    if (hot && !hot.isDestroyed) {
      tableStateRef.current.conditions = hot
        .getPlugin("filters")
        .exportConditions();
      setColumnFilterCount(tableStateRef.current.conditions.length);
    }
    syncVisibleOrders();
    setGridVersion((v) => v + 1);
  }, [syncVisibleOrders]);

  // Every column filter plus the "Filter by Color" one, cleared in one go
  const activeFilterCount =
    columnFilterCount + (orderTypeFilter !== "all" ? 1 : 0);
  const clearAllFilters = () => {
    const hot = hotRef.current?.hotInstance;
    if (hot && !hot.isDestroyed) {
      const filters = hot.getPlugin("filters");
      filters.clearConditions();
      filters.filter();
    }
    setOrderTypeFilter("all");
  };

  const handleAfterColumnSort = useCallback(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;
    tableStateRef.current.sort = hot.getPlugin("columnSorting").getSortConfig();
    setGridVersion((v) => v + 1);
  }, []);

  // Rows are cached per order object, so a checkbox tick (which replaces one
  // order) only converts that order again
  const tableRowCacheRef = useRef(new WeakMap());
  const tableData = useMemo(() => {
    const cache = tableRowCacheRef.current;
    return (filteredOrders || []).map((order) => {
      let row = cache.get(order);
      if (!row) {
        row = toTableRow(order);
        cache.set(order, row);
      }
      return row;
    });
  }, [filteredOrders]);

  // The data is pushed in here instead of through the `data` prop: the React
  // wrapper re-sends every prop on each render, and re-loading the data on
  // every render (e.g. when the selection summary updates) wiped the filters.
  useEffect(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;

    const prevOrders = gridOrdersRef.current;
    const gridData = gridDataRef.current;
    gridOrdersRef.current = filteredOrders;

    // A checkbox tick swaps just one order object. Patch those few rows in
    // place instead of reloading every row; an active column filter or sort
    // is re-applied in case the patched values affect it.
    if (
      prevOrders &&
      gridInstanceRef.current === hot &&
      prevOrders.length === filteredOrders.length &&
      gridData.length === tableData.length
    ) {
      const changed = [];
      for (let i = 0; i < tableData.length; i++) {
        if (prevOrders[i] !== filteredOrders[i]) {
          changed.push(i);
          if (changed.length > MAX_PATCHED_ROWS) break;
        }
      }
      if (changed.length <= MAX_PATCHED_ROWS) {
        if (!changed.length) return;
        const cache = tableRowCacheRef.current;
        changed.forEach((i) => {
          Object.assign(gridData[i], tableData[i]);
          // The patched grid row now belongs to the new order. Drop the old
          // order's cache entry, or if that order object comes back (e.g. a
          // tick is reverted) it would map to this row with the wrong values.
          cache.delete(prevOrders[i]);
          cache.set(filteredOrders[i], gridData[i]);
        });
        const filters = hot.getPlugin("filters");
        const sorting = hot.getPlugin("columnSorting");
        if (filters.isEnabled() && filters.exportConditions().length) {
          filters.filter();
        }
        const sortConfig = sorting.isEnabled() ? sorting.getSortConfig() : [];
        if (sortConfig.length) sorting.sort(sortConfig);
        hot.render();
        selectSavedRows(hot);
        return;
      }
    }

    gridDataRef.current = tableData;
    gridInstanceRef.current = hot;
    hot.updateData(tableData);
    // updateData keeps the filter/sort settings but not their result, so new
    // rows (a reload after saving, the colour filter) would show unfiltered
    const filters = hot.getPlugin("filters");
    const sorting = hot.getPlugin("columnSorting");
    if (filters.isEnabled() && filters.exportConditions().length) {
      filters.filter();
    }
    const sortConfig = sorting.isEnabled() ? sorting.getSortConfig() : [];
    if (sortConfig.length) sorting.sort(sortConfig);
    syncVisibleOrders();
    selectSavedRows(hot);
  }, [filteredOrders, tableData, syncVisibleOrders]);

  // ---------- Jump to an order (notification click) ----------
  // Runs after the data effect above, so the grid already holds these rows.
  // Filters are cleared only when they are what hides the order.
  useEffect(() => {
    if (!focusOrderNo || !isActive) return;
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;

    setSearchInput(orderSearch || "");

    const wanted = String(focusOrderNo);
    const isWanted = (order) => String(order?.["Order#"]) === wanted;
    // Refetched orders reach this table a render after they reach the store
    if (!tableOrders.some(isWanted)) return;
    if (!filteredOrders.some(isWanted)) {
      setOrderTypeFilter("all");
      return;
    }

    const physicalRow = gridDataRef.current.findIndex(isWanted);
    if (physicalRow < 0) return;
    if (hot.toVisualRow(physicalRow) === null) {
      const filters = hot.getPlugin("filters");
      filters.clearConditions();
      filters.filter();
    }

    focusHighlightRef.current = wanted;
    pendingSelectIdsRef.current = [wanted];
    selectSavedRows(hot);
    hot.render();
    // The sheet sits below the stats cards and fits the window, so centring
    // it brings the row (already scrolled to inside the grid) into view
    hot.rootElement.scrollIntoView({ block: "center" });

    clearTimeout(focusHighlightTimerRef.current);
    focusHighlightTimerRef.current = setTimeout(() => {
      focusHighlightRef.current = null;
      if (!hot.isDestroyed) hot.render();
    }, FOCUS_HIGHLIGHT_MS);

    onFocusHandled?.();
  }, [
    focusOrderNo,
    isActive,
    orderSearch,
    tableOrders,
    filteredOrders,
    tableData,
    onFocusHandled,
  ]);

  useEffect(() => () => clearTimeout(focusHighlightTimerRef.current), []);

  // ---------- Find (Ctrl+F) ----------
  // Re-run the search as the query/options change, and whenever the data,
  // sort or filters move cells around. Only rows visible in the grid are searched.
  useEffect(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;

    const timer = setTimeout(() => {
      const matches = [];
      const keys = new Set();

      if (findOpen && findQuery) {
        const options = { matchCase: findMatchCase, wholeCell: findWholeCell };
        for (let row = 0; row < hot.countRows(); row++) {
          const physicalRow = hot.toPhysicalRow(row);
          const order = tableData[physicalRow];
          if (!order) continue;
          hotColumns.forEach((column, col) => {
            if (column.data === "Sno") return;
            if (cellMatchesQuery(order[column.data], findQuery, options)) {
              matches.push({ row, col });
              keys.add(`${physicalRow}:${col}`);
            }
          });
        }
      }

      findHighlightRef.current = { matches: keys, current: "" };
      setFindResults(matches);
      setFindPosition(0);
      hot.render();
    }, 150);

    return () => clearTimeout(timer);
  }, [
    findOpen,
    findQuery,
    findMatchCase,
    findWholeCell,
    tableData,
    gridVersion,
    hotColumns,
  ]);

  const openFind = useCallback(() => {
    setFindOpen(true);
    // Let the input take the keyboard instead of the grid
    hotRef.current?.hotInstance?.unlisten();
    setTimeout(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }, 0);
  }, []);

  const closeFind = () => {
    setFindOpen(false);
    hotRef.current?.hotInstance?.listen();
  };

  // Like Excel's Find Next / Find Previous: move from the currently selected cell
  const goToMatch = (direction) => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || findResults.length === 0) return;

    const current = hot.getSelectedRangeLast()?.highlight;
    const curRow = current?.row ?? -1;
    const curCol = current?.col ?? -1;
    const isAfter = (m) =>
      m.row > curRow || (m.row === curRow && m.col > curCol);
    const isBefore = (m) =>
      m.row < curRow || (m.row === curRow && m.col < curCol);

    let index =
      direction > 0
        ? findResults.findIndex(isAfter)
        : findResults.findLastIndex(isBefore);
    // Wrap around like Excel
    if (index === -1) index = direction > 0 ? 0 : findResults.length - 1;

    const match = findResults[index];
    findHighlightRef.current.current = `${hot.toPhysicalRow(match.row)}:${match.col}`;
    // scrollToCell = true, changeListener = false (keep typing in the find box)
    hot.selectCell(match.row, match.col, match.row, match.col, true, false);
    hot.render();
    setFindPosition(index + 1);
  };

  // Ctrl+F / Cmd+F opens the sheet's find bar instead of the browser's
  useEffect(() => {
    const onKey = (e) => {
      // Hidden behind another tab: leave Ctrl+F to the browser
      if (!isActiveRef.current) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        openFind();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openFind]);

  // Safety net: if a re-render re-initialised the plugins, restore the state
  useEffect(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;

    const { conditions, sort } = tableStateRef.current;

    const sorting = hot.getPlugin("columnSorting");
    if (sort.length && sorting.getSortConfig().length === 0) {
      sorting.sort(sort);
    }

    const filters = hot.getPlugin("filters");
    if (conditions.length && filters.exportConditions().length === 0) {
      filters.importConditions(conditions);
      filters.filter();
    }
  });

  // Read through a ref so the grid callbacks below can stay stable
  const filteredOrdersRef = useRef(filteredOrders);
  filteredOrdersRef.current = filteredOrders;

  // Visual row (after sorting/filtering) → the order it shows
  const getOrderAtRow = useCallback((visualRow) => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || visualRow === null || visualRow === undefined || visualRow < 0)
      return undefined;
    return filteredOrdersRef.current?.[hot.toPhysicalRow(visualRow)];
  }, []);

  // What the grid shows (column filters applied, current sort order) — used by
  // exports, with Order Status limited to the sheet's statuses like the grid
  const getGridOrders = () => {
    const hot = hotRef.current?.hotInstance;
    const orders =
      !hot || hot.isDestroyed
        ? filteredOrders || []
        : Array.from({ length: hot.countRows() }, (_, row) =>
            getOrderAtRow(row),
          ).filter(Boolean);
    return orders.map((order) => {
      const status = toSheetOrderStatus(order["Order Status"]);
      return status === order["Order Status"]
        ? order
        : { ...order, "Order Status": status };
    });
  };

  // Excel's "Filter by Color" — lives in the column dropdown menu
  const colorFilterOptions = [
    { key: "all", label: "All", color: "#e5e7eb" },
    { key: "po", label: "PO", color: orderTypesMap?.po || "#86efac" },
    { key: "rma", label: "RMA", color: orderTypesMap?.rma || "#e5c13e" },
    {
      key: "cancelled",
      label: "Cancelled",
      color: orderTypesMap?.cancelled || "#ea8b81",
    },
    { key: "delivered", label: "Delivered", color: "#86bd93" },
    {
      key: "incomplete",
      label: "Incomplete",
      color: orderTypesMap?.incomplete || "#ff00dd",
    },
  ];
  // Menu item labels are evaluated when the menu opens, so read the latest values via a ref
  const colorFilterRef = useRef({ options: colorFilterOptions, active: "all" });
  colorFilterRef.current = {
    options: colorFilterOptions,
    active: orderTypeFilter,
  };

  // Any filter on the sheet: the color filter or a condition/value filter on any column
  const anyFilterActive = (hot) => {
    if (colorFilterRef.current.active !== "all") return true;
    try {
      return hot.getPlugin("filters").exportConditions().length > 0;
    } catch {
      return false;
    }
  };

  const dropdownMenu = useMemo(
    () => ({
      items: {
        sort_asc: {
          name() {
            return getSortLabels(this)[0];
          },
          callback() {
            sortMenuColumn(this, "asc");
          },
        },
        sort_desc: {
          name() {
            return getSortLabels(this)[1];
          },
          callback() {
            sortMenuColumn(this, "desc");
          },
        },
        color_filter: {
          name: "Filter by Color",
          submenu: {
            items: ["all", "rma", "cancelled", "delivered", "incomplete"].map(
              (key) => ({
                key: `color_filter:${key}`,
                name() {
                  const { options, active } = colorFilterRef.current;
                  const option = options.find((o) => o.key === key);
                  return (
                    `<span style="display:inline-block;width:12px;height:12px;` +
                    `border-radius:3px;border:1px solid #d1d5db;vertical-align:middle;` +
                    `margin-right:8px;background:${option.color}"></span>` +
                    `${option.label}${active === key ? " ✓" : ""}`
                  );
                },
                callback() {
                  setOrderTypeFilter(key);
                },
              }),
            ),
          },
        },
        number_filters: {
          name: "Number Filters",
          hidden() {
            return !isNumericMenuColumn(this);
          },
          submenu: {
            items: [
              { key: "number_filters:top10", name: "Top 10..." },
              { key: "number_filters:above", name: "Above Average" },
              { key: "number_filters:below", name: "Below Average" },
            ].map((item) => ({
              ...item,
              callback() {
                applyNumberFilter(this, item.key.split(":")[1]);
              },
            })),
          },
        },
        separator1: { name: "---------" },
        clear_column_filter: {
          // This column filtered → clear just this column. Otherwise, if any
          // other filter is applied (color filter or another column), offer to
          // clear them all, so the option shows for every applied filter.
          name() {
            const column = getMenuColumn(this);
            if (!columnHasFilter(this, column) && anyFilterActive(this)) {
              return "Clear All Filters";
            }
            const title =
              gridColumns(this)[this.toPhysicalColumn(column)]?.title || "";
            return `Clear Filter From "${title}"`;
          },
          disabled() {
            return !anyFilterActive(this);
          },
          callback() {
            const column = getMenuColumn(this);
            const filters = this.getPlugin("filters");
            if (columnHasFilter(this, column)) {
              filters.clearConditions(column);
            } else {
              filters.clearConditions();
              setOrderTypeFilter("all");
            }
            filters.filter();
          },
        },
        filter_by_condition: {},
        filter_operators: {},
        filter_by_condition2: {},
        filter_by_value: {},
        filter_action_bar: {},
      },
    }),
    [],
  );

  // Enabled once here rather than via props: the React wrapper re-sends every
  // prop on each render, which re-initialises these plugins (dropping the
  // active filter/sort and closing an open dropdown menu).
  useEffect(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;
    hot.updateSettings({
      columnSorting: true,
      // "apply": typing in "Filter by value" checks only the matching values (like
      // Excel), so OK filters to them. The default "show" only hides the others.
      filters: { searchMode: "apply" },
      dropdownMenu,
    });
  }, [dropdownMenu]);

  // Add these calculations inside the component (before the return)
  const summary = useMemo(() => {
    const summaryOrders = visibleOrders ?? filteredOrders;
    if (!summaryOrders || summaryOrders.length === 0) {
      return {
        totalPrice: 0,
        totalCost: 0,
        totalCostPlus4: 0,
        grossProfit: 0,
        grossProfitMinus4: 0,
        count: 0,
        //
        price: 0,
        shipping: 0,
        tax: 0,
        cost: 0,
        vendorShipping: 0,
        vendorTax: 0,
        courierCharges: 0,
        salesTax: 0,
        warehouseCharges: 0,
        customDuties: 0,
        ccPaypal4Percent: 0,
      };
    }

    return summaryOrders.reduce(
      (acc, order) => {
        acc.totalPrice += Number(getFieldValue(order["Total Price"]) || 0);
        acc.totalCost += Number(getFieldValue(order["Total Cost"]) || 0);
        acc.totalCostPlus4 += Number(
          getFieldValue(order["Total Cost+4%"]) || 0,
        );
        acc.grossProfit += Number(getFieldValue(order["Gross Profit"]) || 0);
        acc.grossProfitMinus4 += Number(
          getFieldValue(order["Gross Profit-4%"]) || 0,
        );
        //
        acc.price += Number(getFieldValue(order["Price"]) || 0);
        acc.shipping += Number(getFieldValue(order["Shipping"]) || 0);
        acc.tax += Number(getFieldValue(order["Tax"]) || 0);
        acc.cost += Number(getFieldValue(order["Cost"]) || 0);
        acc.vendorShipping += Number(
          getFieldValue(order["Vendor Shipping"]) || 0,
        );
        acc.vendorTax += Number(getFieldValue(order["Vendor Tax"]) || 0);
        acc.courierCharges += Number(
          getFieldValue(order["Courier Charges"]) || 0,
        );
        acc.salesTax += Number(getFieldValue(order["Sales Tax"]) || 0);
        acc.warehouseCharges += Number(
          getFieldValue(order["Warehouse Charges"]) || 0,
        );
        acc.customDuties += Number(getFieldValue(order["Custom Duties"]) || 0);
        acc.ccPaypal4Percent += Number(
          getFieldValue(order["CC/Paypal 4%"]) || 0,
        );

        acc.count += 1;
        return acc;
      },
      {
        totalPrice: 0,
        totalCost: 0,
        totalCostPlus4: 0,
        grossProfit: 0,
        grossProfitMinus4: 0,
        count: 0,
        //
        price: 0,
        shipping: 0,
        tax: 0,
        cost: 0,
        vendorShipping: 0,
        vendorTax: 0,
        courierCharges: 0,
        salesTax: 0,
        warehouseCharges: 0,
        customDuties: 0,
        ccPaypal4Percent: 0,
      },
    );
  }, [filteredOrders, visibleOrders]);

  const handleBeforeOnCellMouseDown = (event, coords, TD) => {
    // Right click (button === 2) → prevent selection
    if (event.button === 2) {
      event.stopImmediatePropagation(); // stops Handsontable from selecting the cell
      return false;
    }
  };

  const handleAfterGetColHeader = useCallback((col, TH, headerLevel) => {
    // col index starts from 0 for the first data column (Sno)
    const column = columnsOfSheet[col];

    // Right-side divider applies to every header row, not just the top one
    TH.classList.toggle(
      "col-border-right",
      !!column && RIGHT_BORDER_COLUMNS.has(column.data),
    );

    if (headerLevel !== 0) return;
    if (!column) return;

    // Clean previous classes
    TH.classList.remove(
      "htOrderCount",
      "htTotalPrice",
      "htTotalCost",
      "htTotalCost4",
      "htGrossProfit",
      "htGrossProfit4",
      //
      "htPriceRelated",
      "htCostRelated",
    );

    if (column.data === "Order#") {
      TH.classList.add("htOrderCount");
    } else if (column.data === "Total Price") {
      TH.classList.add("htTotalPrice");
    } else if (column.data === "Total Cost") {
      TH.classList.add("htTotalCost");
    } else if (column.data === "Total Cost+4%") {
      TH.classList.add("htTotalCost4");
    } else if (column.data === "Gross Profit") {
      TH.classList.add("htGrossProfit");
    } else if (column.data === "Gross Profit-4%") {
      TH.classList.add("htGrossProfit4");
    } else if (
      column.data === "Price" ||
      column.data === "Shipping" ||
      column.data === "Tax"
    ) {
      TH.classList.add("htPriceRelated");
    } else if (
      column.data === "Courier Charges" ||
      column.data === "Sales Tax" ||
      column.data === "Warehouse Charges" ||
      column.data === "Custom Duties" ||
      column.data === "Cost" ||
      column.data === "Vendor Shipping" ||
      column.data === "Vendor Tax" ||
      column.data === "CC/Paypal 4%"
    ) {
      TH.classList.add("htCostRelated");
    }
  }, [columnsOfSheet]);
  const updateSelectionSummary = useCallback(() => {
    if (isRightClickRef.current) return;

    const hot = hotRef.current?.hotInstance;
    if (!hot) return;

    const selected = hot.getSelected();
    if (!selected || selected.length === 0) {
      setSelectionSummary((prev) =>
        prev.visible ? { sum: 0, count: 0, avg: 0, visible: false } : prev,
      );
      return;
    }

    let sum = 0;
    let count = 0;

    selected.forEach(([r1, c1, r2, c2]) => {
      for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) {
        for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) {
          const raw = hot.getDataAtCell(r, c);
          const extracted = getFieldValue(raw);

          if (extracted === "" || extracted === null || extracted === undefined)
            continue;

          const val = parseFloat(String(extracted).replace(/[^0-9.-]/g, ""));
          if (!isNaN(val)) {
            sum += val;
            count++;
          }
        }
      }
    });

    const avg = count > 0 ? sum / count : 0;

    setSelectionSummary((prev) => {
      if (
        prev.sum === sum &&
        prev.count === count &&
        prev.avg === avg &&
        prev.visible === count > 1
      ) {
        return prev;
      }
      return { sum, count, avg, visible: count > 1 };
    });
  }, []);
  const exportToExcel = async () => {
    if (excelExport) return;
    const visibleRows = getGridOrders();
    if (!visibleRows || visibleRows.length === 0)
      return alert("No data to export");

    const total = visibleRows.length;
    const runId = ++excelRunIdRef.current;
    // Yield to the browser, then stop here if the user cancelled meanwhile
    const pause = async () => {
      await yieldToBrowser();
      if (excelRunIdRef.current !== runId) throw new ExportCancelledError();
    };
    setExcelExport({ message: `Preparing ${total} orders...`, progress: 0 });

    try {
      await pause();

      // Convert rows in time slices so the progress modal and Cancel stay responsive
      const exportRows = [];
      let sliceStart = performance.now();
      for (let i = 0; i < total; i++) {
        if (performance.now() - sliceStart > EXPORT_SLICE_MS) {
          setExcelExport({
            message: `Processing ${i} of ${total} orders...`,
            progress: (i / total) * 0.6,
          });
          await pause();
          sliceStart = performance.now();
        }

        const { order_type, ...order } = visibleRows[i];
        const row = { ...order };
        Object.keys(row).forEach((key) => {
          row[key] = getFieldValue(row[key]);
        });
        exportRows.push(row);
      }

      // Sheet building and file writing are single SheetJS calls — shown as indeterminate
      setExcelExport({ message: "Building spreadsheet...", progress: null });
      await pause();
      const ws = XLSX.utils.json_to_sheet(exportRows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Orders");

      setExcelExport({ message: "Saving Excel file...", progress: null });
      await pause();
      XLSX.writeFile(
        wb,
        `Orders_${new Date().toISOString().slice(0, 10)}.xlsx`,
      );
    } catch (err) {
      if (err instanceof ExportCancelledError) return;
      console.error("Excel export failed:", err);
      alert("Excel export failed. Please try again.");
    } finally {
      if (excelRunIdRef.current === runId) setExcelExport(null);
    }
  };
  const handleSyncOrders = async () => {
    setSyncModalOpen(true);
    // Already running: the click just reopens the progress modal
    if (syncBusy) return;
    beginSyncProgress();
    let syncError;
    try {
      await dispatch(
        postSyncOrder({
          storeId: storeId?.id,
          storeName: syncStoreName,
        }),
      ).unwrap();
    } catch (err) {
      // Already toasted; orders saved before a failure or cancel still load below
      syncError = err || "Sync failed";
    } finally {
      endSyncProgress(syncError);
      dispatch(fetchOrdersAdmin(storeId?.id));
    }
  };

  // Add this handler
  const handleOrderClick = (rowIndex) => {
    // rowIndex is a visual row — map it through sorting/filtering
    const currentOrder = getOrderAtRow(rowIndex);

    if (currentOrder) {
      setIsCreatePartMode(false);
      setIsRMAMode(false);
      setSelectedOrder(currentOrder);
    }
  };
  const importExcel = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".xlsx, .xls";

    input.onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;

      try {
        const result = await dispatch(importOrderFiles(file)).unwrap();

        alert(result.message || "Excel imported successfully!");

        // Refresh the table
        dispatch(fetchOrdersAdmin(storeId?.id));
      } catch (err) {
        alert(err || "Import failed");
      }
    };

    input.click();
  };

  const handleSaveCheckedFields = async () => {
    const isAdmin = getIsAdmin();
    const liveOrders = tableOrders;

    const payload = (liveOrders || [])
      .map((order) => {
        const fields = {};

        CHECKBOX_FIELDS.forEach((field) => {
          const checked = getFieldChecked(order[field]);
          const highlighted = getFieldHighlight(order[field]);

          if (checked === highlighted) return;

          fields[field] = {
            value: getFieldValue(order[field]),
            isTrue: checked,
            isHighlight: checked,
            // colorCode: user?.colour_code || "",
          };
        });

        if (Object.keys(fields).length === 0) return null;

        return {
          order_id: order["Order#"],
          ...fields,
        };
      })
      .filter(Boolean);

    if (payload.length === 0) {
      alert("Nothing to save");
      return;
    }

    dispatch(updateFinanceOrderCheck(payload))
      .unwrap()
      .then(() => {
        pendingSelectIdsRef.current = payload.map((row) => row.order_id);
        dispatch(fetchOrdersAdmin(storeId?.id));
      })
      .catch((error) => {
        console.error("Finance order check failed:", error);
      });
  };
  const ensureColorClass = (color) => {
    // const safe = String(color).replace(/[^a-zA-Z0-9#-]/g, "");
    // Remove # and any invalid characters
    const safe = String(color)
      .replace(/#/g, "hex") // #0000FF → hex0000FF
      .replace(/[^a-zA-Z0-9_-]/g, "");
    const className = `dyn-color-${safe}`;
    const styleId = `style-${className}`;

    if (!document.getElementById(styleId)) {
      const style = document.createElement("style");
      style.id = styleId;
      style.innerHTML = `
      .handsontable td.cancelled-row.${className},
      .handsontable td.delivered-row.${className},
      .handsontable td.incomplete-row.${className},
      .handsontable td.po-row.${className},
      .handsontable td.rma-row.${className},
      .handsontable td.${className} {
        background-color: ${color} !important;
      }
    `;
      document.head.appendChild(style);
    }
    return className;
  };

  const cells = useCallback(
    (row, col) => {
      const order = filteredOrdersRef.current?.[row];
      // Always return a className: the grid caches cell meta, so leaving it
      // out would keep a colour class the cell no longer has
      const cellProperties = { className: "" };
      if (!order) return cellProperties;

      const status = String(order?.["Order Status"] || "").toLowerCase();
      const type = String(order?.order_type || "").toLowerCase();
      const hasRmaOrders =
        Array.isArray(order?.rmaOrderNos) && order.rmaOrderNos.length > 0;

      if (hasRmaOrders) cellProperties.className = "rma-row";
      else if (status === "delivered")
        cellProperties.className = "delivered-row";
      else if (status === "cancelled")
        cellProperties.className = "cancelled-row";
      else if (status === "incomplete")
        cellProperties.className = "incomplete-row";
      else if (type === "incomplete")
        cellProperties.className = "incomplete-row";
      else if (type === "po") cellProperties.className = "po-row";
      else if (type === "rma") cellProperties.className = "rma-row";

      const column = columnsOfSheet[col]?.data;
      if (!column) return cellProperties;

      if (RIGHT_BORDER_COLUMNS.has(column)) {
        cellProperties.className =
          `${cellProperties.className} col-border-right`.trim();
      }

      const isOn = (key) =>
        getFieldHighlight(order[key]) || getFieldChecked(order[key]);

      const getColor = (key) => String(order[key]?.colorCode || "").trim();

      const priceGroup = ["Price", "Shipping", "Tax"];
      const cardGroup = ["Cost", "Vendor Shipping", "Vendor Tax"];
      const costGroup = [
        "Courier Charges",
        "Sales Tax",
        "Warehouse Charges",
        "Custom Duties",
      ];

      let color = "";

      if (priceGroup.includes(column) && isOn(column)) color = getColor(column);
      else if (cardGroup.includes(column) && isOn(column))
        color = getColor(column);
      else if (costGroup.includes(column) && isOn(column))
        color = getColor(column);
      else if (column === "CC/Paypal 4%" && isOn(column))
        color = getColor(column);
      else if (column === "Total Price") color = getColor("Total Price");
      else if (column === "Card Payment") color = getColor("Card Payment");
      else if (column === "Total Cost") color = getColor("Total Cost");
      else if (column === "Total Cost+4%") color = getColor("Total Cost+4%");

      if (color) {
        cellProperties.className =
          `${cellProperties.className || ""} ${ensureColorClass(color)}`.trim();
      }

      return cellProperties;
    },
    // Reads the orders through a ref so it stays stable: a new `cells` would
    // make the grid re-apply all its settings (see MemoHotTable). Changes
    // only when the signed-in user's columns do.
    [columnsOfSheet],
  );

  const nestedHeaders = useMemo(() => {
    return [
      // Top row (summary)
      columnsOfSheet.map((col) => {
        if (col.data === "Order#") {
          return { label: String(summary.count), colspan: 1 };
        }
        if (col.data === "Total Price") {
          return { label: formatCurrency(summary.totalPrice), colspan: 1 };
        }
        if (col.data === "Total Cost") {
          return { label: formatCurrency(summary.totalCost), colspan: 1 };
        }
        if (col.data === "Total Cost+4%") {
          return { label: formatCurrency(summary.totalCostPlus4), colspan: 1 };
        }
        if (col.data === "Gross Profit") {
          return { label: formatCurrency(summary.grossProfit), colspan: 1 };
        }
        if (col.data === "Price") {
          return { label: formatCurrency(summary.price), colspan: 1 };
        }
        if (col.data === "Shipping") {
          return { label: formatCurrency(summary.shipping), colspan: 1 };
        }
        if (col.data === "Tax") {
          return { label: formatCurrency(summary.tax), colspan: 1 };
        }
        if (col.data === "Cost") {
          return { label: formatCurrency(summary.cost), colspan: 1 };
        }
        if (col.data === "Vendor Shipping") {
          return { label: formatCurrency(summary.vendorShipping), colspan: 1 };
        }
        if (col.data === "Vendor Tax") {
          return { label: formatCurrency(summary.vendorTax), colspan: 1 };
        }
        if (col.data === "Courier Charges") {
          return { label: formatCurrency(summary.courierCharges), colspan: 1 };
        }
        if (col.data === "Courier Charges") {
          return { label: formatCurrency(summary.courierCharges), colspan: 1 };
        }
        if (col.data === "Sales Tax") {
          return { label: formatCurrency(summary.salesTax), colspan: 1 };
        }
        if (col.data === "Warehouse Charges") {
          return {
            label: formatCurrency(summary.warehouseCharges),
            colspan: 1,
          };
        }
        if (col.data === "Custom Duties") {
          return { label: formatCurrency(summary.customDuties), colspan: 1 };
        }
        if (col.data === "CC/Paypal 4%") {
          return {
            label: formatCurrency(summary.ccPaypal4Percent),
            colspan: 1,
          };
        }
        if (col.data === "Gross Profit-4%") {
          return {
            label: formatCurrency(summary.grossProfitMinus4),
            colspan: 1,
          };
        }
        return "";
      }),

      // Second row (titles)
      columnsOfSheet.map((col) => col.title),
    ];
    // Keyed on the totals, not the summary object: a checkbox tick rebuilds the
    // summary with the same numbers, and new headers make the grid re-apply
    // all its settings (see MemoHotTable)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(summary), columnsOfSheet]);
  useEffect(() => {
    const styleId = "dynamic-row-colors";
    let styleTag = document.getElementById(styleId);

    if (!styleTag) {
      styleTag = document.createElement("style");
      styleTag.id = styleId;
      document.head.appendChild(styleTag);
    }

    styleTag.innerHTML = `
    .handsontable td.po-row {
      background-color: ${orderTypesMap?.po} !important;
    }
    .handsontable td.rma-row {
      background-color: ${orderTypesMap?.rma} !important;
    }
    .handsontable td.cancelled-row {
      background-color: ${orderTypesMap?.cancelled} !important;
    }
    .handsontable td.incomplete-row {
      background-color: ${orderTypesMap?.incomplete} !important;
    }
    .handsontable td.delivered-row {
      background-color: #d9ead3 !important;
    }
  `;
  }, [
    orderTypesMap?.po,
    orderTypesMap?.rma,
    orderTypesMap?.cancelled,
    orderTypesMap?.incomplete,
  ]);
  // Fetch options when modal opens
  useEffect(() => {
    if (storeId?.id) {
      dispatch(fetchOrderOptions(storeId?.id));
      dispatch(fetchOrderTypesMap(storeId.id));
    }
  }, [storeId?.id]);
  // Esc closes the innermost layer first: an open modal (its own handler),
  // then the Find bar, then full screen
  useModalShortcuts(
    {
      escape: () => {
        if (findOpen) closeFind();
        else setIsFullScreen(false);
      },
    },
    findOpen || isFullScreen,
  );
  const hasPendingChecks = useMemo(() => {
    return (tableOrders || []).some((order) =>
      CHECKBOX_FIELDS.some((field) => {
        const checked = getFieldChecked(order[field]);
        const highlighted = getFieldHighlight(order[field]);
        return checked !== highlighted;
      }),
    );
  }, [tableOrders]);

  useEffect(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot) return;

    const id = setTimeout(() => {
      hot.refreshDimensions();
      // Also runs on mount; don't undo the jump to a notification's order
      if (focusHighlightRef.current) return;
      const row = isFullScreen ? Math.max(hot.countRows() - 1, 0) : 0;
      hot.scrollViewportTo(row, 0);
    }, 60);

    return () => clearTimeout(id);
  }, [isFullScreen]);

  // ---------- Stable grid props (see MemoHotTable) ----------
  // Sized from the server data only, so ticking checkboxes or filtering
  // doesn't make the columns jump. The previous array is kept when the widths
  // come out the same (e.g. after a saved edit), so the grid isn't reconfigured.
  const colWidthsRef = useRef(null);
  const colWidths = useMemo(() => {
    const next = estimateColumnWidths(Orders || [], hotColumns);
    const prev = colWidthsRef.current;
    if (
      prev &&
      prev.length === next.length &&
      prev.every((w, i) => w === next[i])
    )
      return prev;
    colWidthsRef.current = next;
    return next;
  }, [Orders, hotColumns]);

  const handleAfterRenderer = useCallback(
    (td, row, col) => {
      const order = getOrderAtRow(row);
      const column = columnsOfSheet[col]?.data;
      const color = resolveCellColor(order, column);

      // Always set (or clear): cells are recycled, so a cell that lost its
      // colour would otherwise keep the previous one
      td.style.backgroundColor = color || "";

      // Find (Ctrl+F) highlights — toggled so recycled cells don't keep them
      const { matches, current } = findHighlightRef.current;
      const hot = hotRef.current?.hotInstance;
      const key = matches.size && hot ? `${hot.toPhysicalRow(row)}:${col}` : "";
      td.classList.toggle("ht-find-match", Boolean(key) && matches.has(key));
      td.classList.toggle("ht-find-current", Boolean(key) && key === current);

      td.classList.toggle(
        "ht-focus-row",
        focusHighlightRef.current !== null &&
          String(order?.["Order#"]) === focusHighlightRef.current,
      );
    },
    [getOrderAtRow, columnsOfSheet],
  );

  const handleBeforeCellMouseDown = useCallback((event) => {
    isRightClickRef.current = event.button === 2;
  }, []);

  const handleBeforeCellContextMenu = useCallback((event) => {
    event.preventDefault(); // only this is needed
    isRightClickRef.current = true; // reset right-click flag
  }, []);

  const handleAfterSelectionEnd = useCallback(
    (r1, c1, r2, c2) => {
      setTimeout(() => {
        if (isRightClickRef.current) {
          isRightClickRef.current = false;
          return;
        }
        updateSelectionSummary();
      }, 50);

      if (expandingRef.current) return;
      if (r1 < 0 || c1 < 0) return;

      const startCol = Math.min(c1, c2);
      const endCol = Math.max(c1, c2);

      // only when the selection is inside S.no
      if (startCol !== 0 || endCol !== 0) return;

      const hot = hotRef.current?.hotInstance;
      if (!hot) return;

      expandingRef.current = true;
      hot.selectCell(
        Math.min(r1, r2),
        0,
        Math.max(r1, r2),
        hot.countCols() - 1,
        false,
      );
      expandingRef.current = false;
    },
    [updateSelectionSummary],
  );

  const handleAfterDeselect = useCallback(() => {
    setSelectionSummary((prev) =>
      prev.visible ? { sum: 0, count: 0, avg: 0, visible: false } : prev,
    );
  }, []);

  const handleAfterContextMenuHide = useCallback(() => {
    isRightClickRef.current = false;
  }, []);

  // ----- Row actions: shared by the right-click menu and keyboard shortcuts -----
  // offered = shown for this order at all; locked orders show the action
  // greyed out (isOrderEditLocked) and it does nothing
  const orderTypeOf = (order) => String(order?.order_type || "").toLowerCase();
  const orderStatusOf = (order) =>
    String(order?.["Order Status"] || "").toLowerCase();
  const canCreateDocument = (type) => hasPermission(DOCUMENT_PERMISSIONS[type]);
  const isRowActionOffered = (action, order) => {
    if (!order) return false;
    switch (action) {
      case "edit":
        return (
          hasPermission("view_sheet.edit_order") && !isIncompleteOrder(order)
        );
      case "part":
        return (
          hasPermission("view_sheet.po") &&
          !["po", "rma"].includes(orderTypeOf(order)) &&
          orderStatusOf(order) !== "cancelled" &&
          !isIncompleteOrder(order)
        );
      case "rma":
        return (
          hasPermission("view_sheet.rma") &&
          orderTypeOf(order) !== "rma" &&
          orderStatusOf(order) !== "cancelled" &&
          !isIncompleteOrder(order)
        );
      default: // "proforma" | "packing" | "po" documents
        return canGenerateDocuments(order) && canCreateDocument(action);
    }
  };
  const isRowActionLocked = (action, order) =>
    ["edit", "part", "rma"].includes(action) && isOrderEditLocked(order);

  // New part order / RMA: a copy of the order under a freshly generated Order#
  const openChildOrderForm = async (order, mode) => {
    const { order_type, ...originalOrder } = order || {};
    if (!originalOrder["Order#"]) return;
    try {
      const result = await dispatch(
        createGenerateId({
          orderId: String(originalOrder["Order#"]),
          role_id: storeId?.id,
        }),
      ).unwrap();

      if (result.success && result.generated_id) {
        setIsCreatePartMode(mode === "part");
        setIsRMAMode(mode === "rma");
        setParentOrderId(String(originalOrder["Order#"]));
        setSelectedOrder({
          ...originalOrder,
          "Order#": result.generated_id, // only Order# changes
        });
      }
    } catch (err) {
      console.error("Failed to generate part number:", err);
    }
  };

  // Runs a row action on a visual row; false if it isn't available there
  const runRowAction = (action, row) => {
    const order = getOrderAtRow(row);
    if (!isRowActionOffered(action, order)) return false;
    if (isRowActionLocked(action, order)) return false;
    if (action === "edit") handleOrderClick(row);
    else if (action === "part" || action === "rma")
      openChildOrderForm(order, action);
    else setDocumentRequest({ type: action, order });
    return true;
  };

  // The context menu is built once; its callbacks read the latest
  // permissions / handlers through this ref
  const contextMenuRef = useRef(null);
  contextMenuRef.current = {
    isRowActionOffered,
    isRowActionLocked,
    runRowAction,
  };

  const contextMenu = useMemo(() => {
    const orderAtSelection = (hot) => {
      const selected = hot.getSelectedLast();
      if (!selected || selected[0] < 0) return undefined;
      return getOrderAtRow(selected[0]);
    };
    const rowActionItem = (action, label) => ({
      name: menuLabel(label, ROW_ACTION_SHORTCUT_LABELS[action]),
      disabled: function () {
        const order = orderAtSelection(this);
        return (
          !order || contextMenuRef.current.isRowActionLocked(action, order)
        );
      },
      hidden: function () {
        return !contextMenuRef.current.isRowActionOffered(
          action,
          orderAtSelection(this),
        );
      },
      callback: (key, selection) => {
        contextMenuRef.current.runRowAction(action, selection[0].start.row);
      },
    });

    return {
      items: {
        edit: rowActionItem("edit", "Edit"),
        create_part: rowActionItem("part", "Create part order"),
        rma: rowActionItem("rma", "RMA"),
        doc_separator: {
          name: "---------",
          hidden: function () {
            const order = orderAtSelection(this);
            return !DOCUMENT_ACTIONS.some((type) =>
              contextMenuRef.current.isRowActionOffered(type, order),
            );
          },
        },
        doc_proforma: rowActionItem("proforma", "Proforma Invoice (PDF)"),
        doc_packing: rowActionItem("packing", "Packing Slip (PDF)"),
        doc_po: rowActionItem("po", "Purchase Order (PDF)"),
      },
    };
  }, [getOrderAtRow]);

  // Keyboard shortcuts for the row actions, on the selected row. Capture phase
  // so they win over the grid's own keys (F2 = edit cell) and the browser's
  // (Ctrl+E / Ctrl+I)
  const anyModalOpen = Boolean(
    selectedOrder || documentRequest || isAddMode || excelExport || showSyncModal,
  );
  const anyModalOpenRef = useRef(anyModalOpen);
  anyModalOpenRef.current = anyModalOpen;
  useEffect(() => {
    const onKey = (e) => {
      if (e.repeat || !isActiveRef.current || anyModalOpenRef.current) return;
      const action = getRowActionForKey(e);
      if (!action) return;
      const hot = hotRef.current?.hotInstance;
      // Only while the grid has the keyboard (not the search / find box) and
      // no cell is being typed into
      if (!hot || hot.isDestroyed || !hot.isListening()) return;
      if (hot.getActiveEditor()?.isOpened()) return;
      const range = hot.getSelectedRangeLast();
      const row = range?.getTopStartCorner().row;
      if (row === undefined || row < 0) return;

      const ran = contextMenuRef.current.runRowAction(action, row);
      // Keep Ctrl+E / Ctrl+I / Ctrl+M away from the browser even when the
      // action isn't available for this order
      if (ran || e.ctrlKey || e.metaKey) e.preventDefault();
      if (ran) e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // F11 toggles the sheet's full screen view (instead of the browser's own)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "F11" || e.repeat) return;
      if (!isActiveRef.current || anyModalOpenRef.current) return;
      e.preventDefault();
      setIsFullScreen((prev) => !prev);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // A modal takes the keyboard from the grid; when the last one closes, hand
  // it back so the arrow keys and shortcuts work again straight away
  const hadModalOpenRef = useRef(false);
  useEffect(() => {
    const hot = hotRef.current?.hotInstance;
    if (!hot || hot.isDestroyed) return;
    if (anyModalOpen) {
      hadModalOpenRef.current = true;
      hot.unlisten();
    } else if (hadModalOpenRef.current) {
      hadModalOpenRef.current = false;
      if (isActiveRef.current) hot.listen();
    }
  }, [anyModalOpen]);
  // if (orderloading) {
  //   return (
  //     <div style={{ padding: '40px', textAlign: 'center' }}>
  //       <h2>Dashboard - Order Sheet</h2>
  //       <div style={{
  //         display: 'flex',
  //         flexDirection: 'column',
  //         alignItems: 'center',
  //         justifyContent: 'center',
  //         gap: '16px',
  //         marginTop: '60px'
  //       }}>
  //         <div style={{
  //           width: '50px',
  //           height: '50px',
  //           border: '5px solid #f3f3f3',
  //           borderTop: '5px solid #1b51ef',
  //           borderRadius: '50%',
  //           animation: 'spin 1s linear infinite',
  //         }} />
  //         <p style={{ fontSize: '16px', color: '#666' }}>Loading orders...</p>
  //       </div>

  //       <style jsx>{`
  //         @keyframes spin {
  //           0% { transform: rotate(0deg); }
  //           100% { transform: rotate(360deg); }
  //         }
  //       `}</style>
  //     </div>
  //   );
  // }

  // Shown in the toolbar and the full-screen bar while any filter is applied
  const clearFiltersButton = activeFilterCount > 0 && (
    <button
      type="button"
      onClick={clearAllFilters}
      title="Remove every column filter and the colour filter"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        padding: "8px 14px",
        borderRadius: 8,
        border: "1px solid #fca5a5",
        background: "#fff",
        color: "#b91c1c",
        fontSize: 13,
        fontWeight: 600,
        cursor: "pointer",
        whiteSpace: "nowrap",
      }}
    >
      <X size={14} />
      Clear filters ({activeFilterCount})
    </button>
  );

  return (
    <React.Fragment>
      {selectedOrder && (
        <EditOrderDetailModal
          order={flattenOrderValues(selectedOrder)}
          // Fields checked and saved on the sheet (the flattened order above
          // loses that); the form locks them for everyone but admins. A new
          // part order / RMA starts unchecked, so nothing is locked there.
          checkedFields={
            isRMAMode || isCreatePartMode
              ? []
              : CHECKBOX_FIELDS.filter((field) =>
                  getFieldHighlight(selectedOrder[field]),
                )
          }
          onClose={() => setSelectedOrder(null)}
          isRMAMode={isRMAMode}
          isCreatePartMode={isCreatePartMode}
          onSave={(updatedOrderPayload) => {
            const {
              "Total Price": totalPrice,
              "Total Cost": totalCost,
              "Card Payment": cardPayment,
              "Total Cost+4%": totalCostPlus4,
              "Gross Profit": grossProfit,
              "Gross Profit-4%": grossProfitMinus4,
              "Profit %": profitPercent,
              order_type,
              ...updatedOrder
            } = updatedOrderPayload;
            const isCancelledOrder = ["cancelled", "canceled"].includes(
              String(updatedOrder["Order Status"] || "")
                .trim()
                .toLowerCase(),
            );

            // Each request's promise goes back to the form, so a rejected
            // field (e.g. Order#) can be highlighted there
            const reportFailure = (label) => (err) => {
              console.error(`${label} failed:`, err);
              throw err;
            };

            if (isCreatePartMode) {
              // ========== CREATE API ==========
              return dispatch(
                postOrderFiles({
                  payload: {
                    ...updatedOrder,
                    order_type: "po",
                    "Order Status": null,
                    parentId: parentOrderId,
                  },
                  role_id: storeId?.id,
                }),
              )
                .unwrap()
                .then(() => {
                  pendingSelectIdsRef.current = [updatedOrder["Order#"]];
                  dispatch(fetchOrdersAdmin(storeId?.id));
                  setSelectedOrder(null);
                  setIsCreatePartMode(false);
                })
                .catch(reportFailure("Create"));
            } else if (isRMAMode) {
              return dispatch(
                postOrderFiles({
                  payload: {
                    ...updatedOrder,
                    order_type: "rma",
                    "Order Status": null,
                    parentId: parentOrderId,
                  },
                  role_id: storeId?.id,
                }),
              )
                .unwrap()
                .then(() => {
                  pendingSelectIdsRef.current = [updatedOrder["Order#"]];
                  dispatch(fetchOrdersAdmin(storeId?.id));
                  setSelectedOrder(null);
                  setIsRMAMode(false);
                  // Creating an RMA notifies users: update the bell's count now
                  refreshNotifications({ alsoAfterMs: 3000 });
                })
                .catch(reportFailure("Create"));
            } else {
              // ========== UPDATE API ==========
              return dispatch(
                updateOrderFiles({
                  id: updatedOrder["Order#"],
                  data:
                    order_type == "rma"
                      ? { ...updatedOrder, "Order Status": null }
                      : isCancelledOrder
                        ? { ...updatedOrder, "Total Price": totalPrice }
                        : updatedOrder,
                  role_id: storeId?.id,
                }),
              )
                .unwrap()
                .then(() => {
                  pendingSelectIdsRef.current = [updatedOrder["Order#"]];
                  dispatch(fetchOrdersAdmin(storeId?.id));
                  setSelectedOrder(null);
                  // RMA changes notify users too: update the bell's count now
                  if (order_type == "rma") {
                    refreshNotifications({ alsoAfterMs: 3000 });
                  }
                })
                .catch(reportFailure("Update"));
            }
          }}
        />
      )}
      {documentRequest && (
        <OrderDocumentModal
          type={documentRequest.type}
          order={documentRequest.order}
          orders={tableOrders}
          onClose={() => setDocumentRequest(null)}
        />
      )}
      {isAddMode && (
        <OrderDetailModal
          order={null}
          onClose={() => {
            setIsAddMode(false);
          }}
          onSave={(data, isNew) => {
            if (!isNew) return Promise.resolve();

            const payload = {
              ...data,
              "Charged Vendor": data["Charged Vendor"]
                ? data["Charged Vendor"]
                : "No",
            };

            return dispatch(
              postOrderFiles({
                payload,
                role_id: storeId?.id,
              }),
            )
              .unwrap()
              .then(() => {
                dispatch(fetchOrdersAdmin(storeId?.id));
                setSelectedOrder(null);
              });
          }}
        />
      )}
      <div style={{ padding: "20px" }}>
        {/* 1536px and up: title, search and buttons on one row.
            Below that: title, then a full-width search, then the buttons
            stretched across the full width (wrapping on narrow screens) */}
        <div
          className="flex items-center gap-3 max-2xl:flex-col max-2xl:items-stretch max-2xl:gap-2"
          style={{
            position: "sticky",
            top: "0px",
            zIndex: 30,
            background: "#fff",
            marginBottom: "16px",
            padding: "12px 0",
          }}
        >
          <h2 className="whitespace-nowrap 2xl:mr-auto">
            Dashboard - Order Sheet
          </h2>

          <div
            className="2xl:w-[260px]"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: "0 10px",
                height: "38px",
                border: "1px solid #d1d5db",
                borderRadius: "6px",
                background: "#fff",
              }}
            >
              <Search size={16} color="#9ca3af" style={{ flexShrink: 0 }} />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => handleSearchChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runOrderSearch(searchInput);
                  if (e.key === "Escape" && searchInput) {
                    setSearchInput("");
                    runOrderSearch("");
                  }
                }}
                placeholder="Search by keyword"
                title="Order No, Customer, Email, Part#, Status, Date, Tracking, etc."
                style={{
                  flex: 1,
                  minWidth: 0,
                  border: "none",
                  outline: "none",
                  fontSize: "13px",
                  background: "transparent",
                }}
              />
              {orderloading && searchInput ? (
                <span
                  style={{
                    width: "14px",
                    height: "14px",
                    border: "2px solid #c7d2fe",
                    borderTopColor: "#4f46e5",
                    borderRadius: "50%",
                    flexShrink: 0,
                  }}
                  className="animate-spin"
                />
              ) : (
                searchInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchInput("");
                      runOrderSearch("");
                    }}
                    title="Clear search"
                    style={{
                      display: "flex",
                      border: "none",
                      background: "transparent",
                      cursor: "pointer",
                      padding: 0,
                      color: "#9ca3af",
                    }}
                  >
                    <X size={16} />
                  </button>
                )
              )}
          </div>

          {/* Labels stay on one line; below 1536px the buttons share the
              full width equally */}
          <div
            className="flex flex-wrap items-center justify-end gap-3 max-2xl:gap-2 [&_button]:whitespace-nowrap [&>button]:justify-center max-2xl:[&>button]:flex-1 max-2xl:[&>button]:!px-3 max-2xl:[&>button]:!py-1.5 max-2xl:[&>button]:text-sm"
          >
            {clearFiltersButton}
            {permissionOfSaveBtn && hasPendingChecks && (
              <button
                onClick={handleSaveCheckedFields}
                style={{
                  padding: "8px 16px",
                  background: "#db2777",
                  color: "white",
                  border: "none",
                  borderRadius: "6px",
                  cursor: "pointer",
                }}
                disabled={orderCheckLoading}
              >
                {orderCheckLoading ? "Loading..." : "Save"}
              </button>
            )}
            {hasPermission("view_sheet.sync_orders") && (
              <button
                onClick={handleSyncOrders}
                title={
                  syncBusy
                    ? "Sync in progress — click to view"
                    : "Sync orders from BigCommerce"
                }
                style={{
                  padding: "8px 16px",
                  background: "gray",
                  color: "white",
                  border: "none",
                  borderRadius: "6px",
                  cursor: "pointer",
                }}
              >
                {syncProgress
                  ? `Syncing... ${syncProgress.synced ?? 0} orders`
                  : syncLoading
                    ? "Sync..."
                    : "Sync Orders"}
              </button>
            )}
            {showSyncModal && (
              <SyncProgressModal
                storeName={syncStoreName}
                progress={syncProgress}
                result={syncResult}
                cancelling={syncCancelling}
                onCancel={cancelSync}
                onHide={() => setSyncModalOpen(false)}
                onClose={closeSyncModal}
              />
            )}

            {hasPermission("view_sheet.download_excel") && (
              <button
                onClick={exportToExcel}
                disabled={Boolean(excelExport)}
                style={{
                  padding: "8px 16px",
                  background: "#4CAF50",
                  color: "white",
                  border: "none",
                  borderRadius: "6px",
                  cursor: excelExport ? "progress" : "pointer",
                  opacity: excelExport ? 0.7 : 1,
                }}
              >
                {excelExport ? "Exporting..." : "Download Excel"}
              </button>
            )}
            {excelExport && (
              <ExportProgressModal
                title="Exporting Excel"
                message={excelExport.message}
                progress={excelExport.progress}
                onCancel={cancelExcelExport}
              />
            )}
            {hasPermission("view_sheet.import_excel") && (
              <button
                onClick={importExcel}
                style={{
                  padding: "8px 16px",
                  background: "#1b51ef",
                  color: "white",
                  border: "none",
                  borderRadius: "6px",
                  cursor: "pointer",
                }}
              >
                Import Excel
              </button>
            )}
            {/* Export PDF */}
            {hasPermission("view_sheet.export_pdf") && (
              <ExportOrdersPdf getOrders={getGridOrders} />
            )}
            {/* A Proforma Invoice typed in by hand; shown only with the
                Proforma Invoice permission */}
            <NewProformaButton variant="toolbar" />
            {hasPermission("view_sheet.add_order") && (
              <button
                onClick={() => setIsAddMode(true)}
                className="bg-indigo-600"
                style={{
                  padding: "8px 16px",
                  color: "white",
                  border: "none",
                  borderRadius: "6px",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                }}
              >
                Add Order
              </button>
            )}
          </div>
        </div>
        {/* Summary Bar */}

        {/* ← Add this div with higher z-index control */}
        <div
          style={{
            position: isFullScreen ? "fixed" : "relative",
            inset: isFullScreen ? 0 : "auto",
            zIndex: isFullScreen ? 80 : 10,
            background: "#fff",
            display: "flex",
            flexDirection: "column",
            padding: isFullScreen ? "8px 12px 12px" : "0 0 48px",
          }}
        >
          {/* Loading overlay — dims the table while orders are fetched or checks are saved */}
          {(orderloading || orderCheckLoading) && (
            <div
              aria-busy="true"
              aria-live="polite"
              style={{
                position: "absolute",
                inset: 0,
                zIndex: 200,
                background: "rgba(255, 255, 255, 0.6)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "progress",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                  padding: "10px 16px",
                  background: "#fff",
                  borderRadius: "999px",
                  boxShadow: "0 4px 12px rgba(0,0,0,0.12)",
                  fontSize: "13px",
                  fontWeight: 600,
                  color: "#4f46e5",
                }}
              >
                <span
                  className="animate-spin"
                  style={{
                    width: "18px",
                    height: "18px",
                    border: "3px solid #c7d2fe",
                    borderTopColor: "#4f46e5",
                    borderRadius: "50%",
                  }}
                />
                {orderCheckLoading ? "Saving checks..." : "Loading orders..."}
              </div>
            </div>
          )}
          {isFullScreen && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                height: 44,
                flexShrink: 0,
              }}
            >
              <button
                type="button"
                onClick={() => setIsFullScreen(false)}
                title="Exit full screen (Esc / F11)"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "8px 14px",
                  borderRadius: 8,
                  border: "1px solid #d1d5db",
                  background: "#fff",
                  color: "#111827",
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: "pointer",
                  boxShadow: "0 2px 8px rgba(0,0,0,0.12)",
                }}
              >
                ← Back
              </button>
              {clearFiltersButton}
              {/* Save checked fields without leaving full screen */}
              {permissionOfSaveBtn && hasPendingChecks && (
                <button
                  type="button"
                  onClick={handleSaveCheckedFields}
                  disabled={orderCheckLoading}
                  style={{
                    padding: "8px 16px",
                    borderRadius: 8,
                    border: "none",
                    background: "#db2777",
                    color: "#fff",
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: orderCheckLoading ? "progress" : "pointer",
                    boxShadow: "0 2px 8px rgba(219,39,119,0.3)",
                  }}
                >
                  {orderCheckLoading ? "Saving..." : "Save"}
                </button>
              )}
            </div>
          )}
          <style>{`
            /* Filtered column header (Handsontable adds htFiltersActive):
               solid indigo, white text and an amber underline, with the
               dropdown arrow swapped for a funnel (like Excel), so filtered
               columns stand out at a glance */
            .handsontable thead th.htFiltersActive {
              background-color: #4f46e5 !important;
              color: #fff !important;
              box-shadow: inset 0 -3px 0 #f59e0b !important;
            }
            .handsontable thead th.htFiltersActive .colHeader {
              color: #fff !important;
            }
            /* Dropdown button: white funnel on a faint white chip */
            .handsontable thead th.htFiltersActive .changeType::before {
              background-color: #fff !important;
              -webkit-mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M21 4H3l7 8.3V18l4 2v-7.7L21 4z'/%3E%3C/svg%3E") !important;
              mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M21 4H3l7 8.3V18l4 2v-7.7L21 4z'/%3E%3C/svg%3E") !important;
            }
            .handsontable thead th.htFiltersActive .changeType::after {
              background-color: rgba(255, 255, 255, 0.2) !important;
            }
            .handsontable td.ht-find-match.ht-find-match {
              background-color: #fff3a3 !important;
            }
            .handsontable td.ht-find-current.ht-find-current {
              background-color: #ffc53d !important;
            }
            .handsontable td.ht-focus-row.ht-focus-row {
              background-color: #bfdbfe !important;
              box-shadow: inset 0 2px 0 #2563eb, inset 0 -2px 0 #2563eb;
            }
          `}</style>
          {findOpen && (
            <div
              data-keep-selection
              style={{
                position: "absolute",
                top: isFullScreen ? 8 : 4,
                right: 16,
                zIndex: 250,
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "6px 8px",
                background: "#fff",
                border: "1px solid #d1d5db",
                borderRadius: 8,
                boxShadow: "0 6px 20px rgba(0,0,0,0.15)",
                fontSize: 13,
              }}
            >
              <input
                ref={findInputRef}
                value={findQuery}
                onChange={(e) => setFindQuery(e.target.value)}
                onFocus={() => hotRef.current?.hotInstance?.unlisten()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    goToMatch(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape") {
                    e.stopPropagation(); // don't also leave full screen
                    closeFind();
                  }
                }}
                placeholder="Find in sheet"
                style={{
                  width: 200,
                  padding: "6px 8px",
                  border: "1px solid #d1d5db",
                  borderRadius: 6,
                  outline: "none",
                }}
              />
              <span
                style={{ minWidth: 70, color: "#6b7280", textAlign: "center" }}
              >
                {!findQuery
                  ? ""
                  : findResults.length === 0
                    ? "No results"
                    : findPosition
                      ? `${findPosition} of ${findResults.length}`
                      : `${findResults.length} found`}
              </span>
              <button
                type="button"
                title="Find previous (Shift+Enter)"
                onClick={() => goToMatch(-1)}
                disabled={findResults.length === 0}
                style={{
                  padding: "4px 8px",
                  border: "1px solid #d1d5db",
                  borderRadius: 6,
                  background: "#fff",
                  cursor: "pointer",
                }}
              >
                ↑
              </button>
              <button
                type="button"
                title="Find next (Enter)"
                onClick={() => goToMatch(1)}
                disabled={findResults.length === 0}
                style={{
                  padding: "4px 8px",
                  border: "1px solid #d1d5db",
                  borderRadius: 6,
                  background: "#fff",
                  cursor: "pointer",
                }}
              >
                ↓
              </button>
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={findMatchCase}
                  onChange={(e) => setFindMatchCase(e.target.checked)}
                />
                Match case
              </label>
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={findWholeCell}
                  onChange={(e) => setFindWholeCell(e.target.checked)}
                />
                Entire cell
              </label>
              <button
                type="button"
                title="Close (Esc)"
                onClick={closeFind}
                style={{
                  padding: "2px 8px",
                  border: "none",
                  background: "transparent",
                  fontSize: 16,
                  cursor: "pointer",
                  color: "#6b7280",
                }}
              >
                ×
              </button>
            </div>
          )}
          <MemoHotTable
            ref={hotRef}
            // No `data` prop: rows are loaded via hot.updateData(tableData) above.
            // Every prop here must be stable (module constant, useMemo or
            // useCallback) or the whole grid redraws on each render.
            startRows={0}
            columns={hotColumns}
            style={HOT_STYLE}
            colHeaders={true}
            rowHeaders={false}
            selectionMode="multiple"
            afterRenderer={handleAfterRenderer}
            fragmentSelection={false}
            afterOnCellMouseDown={stopHeaderMouseDown}
            beforeOnCellMouseDown={handleBeforeCellMouseDown}
            beforeOnCellContextMenu={handleBeforeCellContextMenu}
            afterSelectionEnd={handleAfterSelectionEnd}
            afterDeselect={handleAfterDeselect}
            afterContextMenuHide={handleAfterContextMenuHide}
            stretchH="all"
            wordWrap={false}
            autoColumnSize={false}
            colWidths={colWidths}
            height={isFullScreen ? "calc(100vh - 70px)" : "calc(100vh - 180px)"}
            width="100%"
            licenseKey="non-commercial-and-evaluation"
            // columnSorting / filters / dropdownMenu are enabled in a useEffect
            afterFilter={handleAfterFilter}
            afterColumnSort={handleAfterColumnSort}
            // contextMenu={true}
            manualColumnResize={true}
            fixedColumnsStart={2}
            renderAllRows={false}
            // Important settings
            readOnly={true}
            disableVisualSelection={false}
            outsideClickDeselects={outsideClickDeselects}
            afterGetColHeader={handleAfterGetColHeader}
            nestedHeaders={nestedHeaders}
            contextMenu={contextMenu}
            cells={cells}
            emptyDataMessage="No orders found"
          />

          {!isFullScreen && (
            <button
              type="button"
              onClick={() => setIsFullScreen(true)}
              title="Full screen (F11)"
              style={{
                position: "absolute",
                left: "50%",
                bottom: "10px",
                transform: "translateX(-50%)",
                zIndex: 20,
                padding: "8px 16px",
                borderRadius: "999px",
                border: "1px solid #c7d2fe",
                background: "#4f46e5",
                color: "#fff",
                fontSize: "13px",
                fontWeight: 600,
                cursor: "pointer",
                boxShadow: "0 4px 12px rgba(79,70,229,0.25)",
              }}
            >
              Full screen
            </button>
          )}
          {/* Selection Summary Badge */}
          {selectionSummary?.visible && (
            <div
              style={{
                position: "absolute",
                left: "70%",
                bottom: "10px",
                background: "#e8f5e9",
                border: "1px solid #81c784",
                borderRadius: "6px",
                padding: "8px 14px",
                fontSize: "13px",
                fontWeight: "600",
                color: "#2e7d32",
                boxShadow: "0 3px 10px rgba(0,0,0,0.12)",
                zIndex: 9999,
                display: "flex",
                gap: "10px",
                alignItems: "center",
                pointerEvents: "none",
              }}
            >
              <span>
                Sum:{" "}
                {selectionSummary.sum.toLocaleString("en-US", {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </span>
              <span style={{ opacity: 0.5 }}>|</span>
              <span>
                Avg:{" "}
                {selectionSummary.avg.toLocaleString("en-US", {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </span>
              <span style={{ opacity: 0.5 }}>|</span>
              <span>Count: {selectionSummary.count}</span>
            </div>
          )}
        </div>
      </div>
    </React.Fragment>
  );
}

// Memoized so Dashboard re-renders that keep the same Orders skip the sheet
export default React.memo(OrderListTable);
