export const toNumber = (price) => {
  if (!price) return 0;
  const isNegative = price.toString().trim().startsWith("-");
  const value = parseFloat(price.toString().replace(/[^0-9.]/g, ""));
  return isNegative ? -value : value;
};
export const formatToday = () => {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const year = date.getFullYear();
  return `${month}/${day}/${year}`;
};
// Date fields that can't be set later than today (add and edit order forms)
export const NO_FUTURE_DATE_FIELDS = ["Order Date", "Charged Date"];
// True when a picked/typed date falls after today
export const isFutureDate = (date) => {
  if (!date) return false;
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  return date > endOfToday;
};
// Charged Date and Order Date are the same; if only one is present, copy it to the other
export const syncOrderDates = (order) => {
  if (!order || typeof order !== "object") return order;
  const orderDate = String(order["Order Date"] || "").trim();
  const chargedDate = String(order["Charged Date"] || "").trim();
  if (orderDate && !chargedDate) return { ...order, "Charged Date": orderDate };
  if (chargedDate && !orderDate) return { ...order, "Order Date": chargedDate };
  return order;
};
export const standFor = {
  rma: "Return Merchandise Authorization",
  po: "Create Part Order",
  cancelled: "Cancelled",
};
export const normalizeOrderOptions = (apiData) => {
  if (!apiData || typeof apiData !== "object") return {};

  const map = {};

  Object.entries(apiData).forEach(([key, value]) => {
    // Only keep keys that have an array of options
    if (Array.isArray(value)) {
      map[key] = value;
    }
  });

  // Mirrored fields share one option list so a copied value is always selectable
  Object.entries(MIRRORED_FIELDS).forEach(([key, pair]) => {
    if (map[key] || map[pair]) {
      map[key] = [...new Set([...(map[key] || []), ...(map[pair] || [])])];
    }
  });

  return map;
};

export const ENTRY_CHECK_MAX_LENGTH = 2000;

// Fields that hold the same value; editing one fills the other
export const MIRRORED_FIELDS = {
  "Lead Source": "Order Source",
  "Order Source": "Lead Source",
};
export const withMirroredField = (data, name, value) => {
  const pair = MIRRORED_FIELDS[name];
  return pair
    ? { ...data, [name]: value, [pair]: value }
    : { ...data, [name]: value };
};

const CHECKBOX_STORAGE_KEY = "orderCheckboxState";
const FINANCE_HIDDEN_FIELDS = new Set([
  "Brands",
  "Category",
  "Part#",
  "Qty",
  "Condition",
  "Shipping A/C",
  "Bill to address",
  "Ship to address",
  "City",
  "State",
  "Country",
  "Carrier",
  "Customer Company",
  "Email",
  "Phone",
  "Customer PO#",
  "Vendor",
  // "Vendor order#" is shown to Finance (requested by Shehroz Ahmed)
  "Vendor Part#",
]);
export const CHECKBOX_FIELDS = [
  "Price",
  "Shipping",
  "Tax",
  "Cost",
  "Vendor Shipping",
  "Vendor Tax",
  "Courier Charges",
  "Sales Tax",
  "Warehouse Charges",
  "Custom Duties",
  "CC/Paypal 4%",
];
export const cloneOrders = (orders) => {
  try {
    return structuredClone(orders || []);
  } catch {
    return JSON.parse(JSON.stringify(orders || []));
  }
};

/** Optional hook so the renderer can update React state instead of HOT internals */
let onCheckboxChange = null;
export const setCheckboxChangeHandler = (fn) => {
  onCheckboxChange = fn;
};
export const getSavedCheckboxState = () => {
  try {
    return JSON.parse(localStorage.getItem(CHECKBOX_STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
};
export const getFieldValue = (field) => {
  if (field && typeof field === "object") return Number(field?.value) ?? "";
  return field ?? "";
};

export const getFieldChecked = (field) => {
  if (field && typeof field === "object") return Boolean(field.isTrue);
  return false;
};

export const getFieldHighlight = (field) => {
  if (field && typeof field === "object") return Boolean(field.isHighlight);
  return false;
};
export const saveCheckboxState = (payload) => {
  const saved = getSavedCheckboxState();

  payload.forEach((row) => {
    const id = String(row.order_id);
    const { order_id, ...fields } = row;
    saved[id] = { ...(saved[id] || {}), ...fields };
  });

  localStorage.setItem(CHECKBOX_STORAGE_KEY, JSON.stringify(saved));
};

export const applySavedCheckboxState = (orders) => {
  const saved = getSavedCheckboxState();

  return (orders || []).map((order) => {
    const row = saved[String(order["Order#"])];
    if (!row) return order;

    const next = { ...order };

    CHECKBOX_FIELDS.forEach((field) => {
      if (!row[field]) return;
      next[field] = {
        value: row[field].value ?? getFieldValue(order[field]),
        isTrue: Boolean(row[field].isTrue),
        isHighlight: Boolean(row[field].isHighlight),
        colorCode: row[field].colorCode || "",
      };
    });

    const priceGroupOn = ["Price", "Shipping", "Tax"].some(
      (key) => getFieldHighlight(next[key]) || getFieldChecked(next[key]),
    );

    next["Total Price"] = {
      value: getFieldValue(next["Total Price"]) || 0,
      isHighlight: priceGroupOn,
    };

    return next;
  });
};

// Read the logged-in user from redux-persist storage; null when missing or unparsable.
// The grid's checkbox renderer asks for the role on every cell it draws, so the
// parsed user is reused until the stored auth text changes (login / logout).
let cachedAuthText;
let cachedUser = null;
const getPersistedUser = () => {
  let authText = null;
  try {
    authText = localStorage.getItem("persist:auth");
  } catch {
    return null;
  }
  if (authText === cachedAuthText) return cachedUser;
  cachedAuthText = authText;
  try {
    const persistedAuth = JSON.parse(authText || "null");
    const user = persistedAuth?.user;
    cachedUser =
      !user || user === "undefined" || user === "null"
        ? null
        : typeof user === "string"
          ? JSON.parse(user)
          : user;
  } catch {
    cachedUser = null;
  }
  return cachedUser;
};

export const getIsAdmin = () => {
  // const value = localStorage.getItem("isAdmin");
  // return value === true || value === "true";
  const user = getPersistedUser();

  return [1, 2].includes(user?.role_id);
};
export const getIsFinance = () => {
  // const value = localStorage.getItem("isAdmin");
  // return value === true || value === "true";
  const user = getPersistedUser();

  return [3].includes(user?.role_id);
};
export const getIsOperation = () => {
  const user = getPersistedUser();

  return [5].includes(user?.role_id);
};

// Slugs the Super Admin grants from the "Documents" permission group. The
// proforma / packing / po keys match the order document types.
export const DOCUMENT_PERMISSIONS = {
  proforma: "documents.proforma_invoice",
  packing: "documents.packing_slip",
  po: "documents.purchase_order",
  history: "documents.history",
};

// What each store prints on its documents; `name` is the store API's field
export const STORE_COMPANY_FIELDS = [
  { name: "company_name", label: "Company name" },
  { name: "company_phone", label: "Phone" },
  { name: "company_address", label: "Company address", wide: true },
  { name: "company_email", label: "Email" },
  { name: "company_website", label: "Website" },
];
// In the order they print; `label` is also the label on the Proforma Invoice
export const STORE_BANK_FIELDS = [
  { name: "bank_account_number", label: "IBAN / Account Number" },
  { name: "bank_routing_number", label: "Routing number (for Wire and ACH)" },
  { name: "bank_swift_code", label: "BIC / Swift Code" },
  { name: "bank_account_name", label: "Account Name" },
  { name: "bank_address", label: "Bank Address" },
  { name: "bank_account_type", label: "Type" },
  { name: "bank_name", label: "Bank Name" },
  { name: "bank_account_currency", label: "Account Currency" },
];

// Operation users can tick only these fields (finance flow: check what isn't highlighted yet)
const OPERATION_CHECKBOX_FIELDS = ["CC/Paypal 4%"];
// Finance users tick every checkbox field except these (they don't handle the merchant fee)
const FINANCE_EXCLUDED_CHECKBOX_FIELDS = ["CC/Paypal 4%"];

// toLocaleString with options builds a new Intl.NumberFormat on every call
// (~35x slower); the grid formats every number cell it draws, so reuse them
const numberFormats = new Map();
const getNumberFormat = (minDecimals, maxDecimals) => {
  const key = `${minDecimals}:${maxDecimals}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: minDecimals,
      maximumFractionDigits: maxDecimals,
    });
    numberFormats.set(key, format);
  }
  return format;
};

// Display a number with thousand separators (1234.5 → "1,234.50"); non-numbers pass through
export const formatNumberCell = (value, minDecimals = 2, maxDecimals = 2) => {
  const str = String(value ?? "").trim();
  if (str === "" || str === "NaN") return "";
  const num = Number(str.replace(/[$,\s]/g, ""));
  if (!Number.isFinite(num)) return str;
  return getNumberFormat(minDecimals, maxDecimals).format(num);
};

const makeCheckboxRenderer = (fieldName) => {
  return function (instance, td, row, col, prop, cellValue) {
    // Read the raw { value, isTrue, ... } object from the source row, since the
    // column's valueGetter (used by filters/sorting) may pass a flattened value.
    // getSourceDataAtCell, not getSourceDataAtRow: the latter copies the whole
    // row on every call, which dominated the grid's render time.
    const value =
      instance.getSourceDataAtCell(instance.toPhysicalRow(row), col) ??
      cellValue;
    const val = getFieldValue(value);
    const checked = getFieldChecked(value);
    const highlighted = getFieldHighlight(value);
    const isAdmin = getIsAdmin();
    const isFinanceField =
      getIsFinance() && !FINANCE_EXCLUDED_CHECKBOX_FIELDS.includes(fieldName);
    const isOperationField =
      getIsOperation() && OPERATION_CHECKBOX_FIELDS.includes(fieldName);
    const hasAmount = toNumber(val) > 0;
    // Finance / Operation users get no checkboxes on incomplete orders
    // (by status or order type); admins keep theirs
    const physicalRow = instance.toPhysicalRow(row);
    const isIncomplete = ["Order Status", "order_type"].some(
      (key) =>
        String(instance.getSourceDataAtCell(physicalRow, key) || "")
          .trim()
          .toLowerCase() === "incomplete",
    );
    td.innerHTML = "";

    const wrap = document.createElement("div");
    wrap.style.display = "flex";
    wrap.style.gap = "2px";
    wrap.style.alignItems = "center";

    const span = document.createElement("span");
    span.textContent = formatNumberCell(val);

    // const shouldShowCheckbox = isAdmin
    //   ? highlighted
    //   : isFinance
    //     ? !highlighted
    //     : false;
    const shouldShowCheckbox =
      hasAmount &&
      (isAdmin
        ? highlighted
        : (isFinanceField || isOperationField) && !isIncomplete
          ? !highlighted
          : false);

    if (shouldShowCheckbox) {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = checked;
      checkbox.style.accentColor = "#1B51EF";

      checkbox.addEventListener("mousedown", (e) => e.stopPropagation());
      checkbox.addEventListener("click", (e) => {
        e.stopPropagation();

        const physicalRow = instance.toPhysicalRow(row);
        const current = instance.getSourceDataAtRow(physicalRow);
        if (!current) return;

        const nextField = {
          value: getFieldValue(current[fieldName]),
          isTrue: e.target.checked,
          isHighlight: getFieldHighlight(current[fieldName]),
          colorCode: current[fieldName]?.colorCode || "",
        };

        // Prefer React update — avoids Object.defineProperty on "Price"/"Shipping"
        if (onCheckboxChange) {
          onCheckboxChange(current["Order#"], fieldName, nextField);
          return;
        }

        // Fallback: mutate the cloned row only (never setSourceDataAtCell)
        current[fieldName] = nextField;
      });

      wrap.appendChild(checkbox);
    }

    wrap.appendChild(span);
    td.appendChild(wrap);
    return td;
  };
};
const makeValueRenderer = (fieldName) => {
  return function (instance, td, row, col) {
    const raw = instance.getSourceDataAtCell(instance.toPhysicalRow(row), col);
    td.textContent = formatNumberCell(getFieldValue(raw));
    return td;
  };
};
export const allColumnsOfSheet = [
  {
    data: "Sno",
    title: "S.no",
    width: 60,
    readOnly: true,
    renderer: function (instance, td, row) {
      td.innerHTML = row + 1; // Serial number starting from 1
      td.style.textAlign = "center";
      return td;
    },
  },
  { data: "Order#", title: "Order#" },
  { data: "Charged Date", title: "Charged Date" },
  { data: "Lead Source", title: "Lead Source" },
  { data: "Procured By", title: "Procured By" },
  { data: "Order Date", title: "Order Date" },
  { data: "Refund Date", title: "Refund Date" },
  { data: "Sales Agent", title: "Sales Agent" },
  { data: "Invoice#", title: "Invoice#" },
  { data: "Invoice Link", title: "Invoice Link" },
  { data: "Order Source", title: "Order Source" },
  { data: "Payment Status", title: "Payment Status" },
  // hide for finance users
  { data: "Brands", title: "Brands" },
  { data: "Category", title: "Category" },
  { data: "Part#", title: "Part#" },
  { data: "Qty", title: "Qty" },
  { data: "Condition", title: "Condition" },
  { data: "Shipping A/C", title: "Shipping A/C" },
  { data: "Bill to address", title: "Bill to address" },
  { data: "Ship to address", title: "Ship to address" },
  { data: "City", title: "City" },
  { data: "State", title: "State" },
  { data: "Country", title: "Country" },
  { data: "Carrier", title: "Carrier" },
  //
  { data: "Tracking", title: "Tracking#" },
  { data: "Order Status", title: "Order Status" },
  { data: "Reasons (IF any)", title: "Reasons (IF any)" },
  { data: "Customer", title: "Customer" },

  // hide for finance users
  { data: "Customer Company", title: "Customer Company" },
  { data: "Email", title: "Email" },
  { data: "Phone", title: "Phone" },
  { data: "Customer PO#", title: "Customer PO#" },
  //

  { data: "Price", title: "Price", renderer: makeCheckboxRenderer("Price") },
  {
    data: "Shipping",
    title: "Shipping",
    renderer: makeCheckboxRenderer("Shipping"),
  },
  { data: "Tax", title: "Tax", renderer: makeCheckboxRenderer("Tax") },

  // hide for finance users
  { data: "Vendor", title: "Vendor" },
  { data: "Vendor order#", title: "Vendor order#" },
  { data: "Vendor Part#", title: "Vendor Part#" },
  //

  {
    data: "CC/Paypal 4%",
    title: "CC/Paypal 4%",
    renderer: makeCheckboxRenderer("CC/Paypal 4%"),
  },
  { data: "Charged Vendor", title: "Charged Vendor" },
  { data: "Paid Via", title: "Paid Via" },
  { data: "Cost", title: "Cost", renderer: makeCheckboxRenderer("Cost") },
  {
    data: "Vendor Shipping",
    title: "Vendor Shipping",
    renderer: makeCheckboxRenderer("Vendor Shipping"),
  },
  {
    data: "Vendor Tax",
    title: "Vendor Tax",
    renderer: makeCheckboxRenderer("Vendor Tax"),
  },
  // new filds added on 2024-06-05 total cost
  {
    data: "Courier Charges",
    title: "Courier Charges",
    renderer: makeCheckboxRenderer("Courier Charges"),
  },
  {
    data: "Sales Tax",
    title: "Sales Tax",
    renderer: makeCheckboxRenderer("Sales Tax"),
  },
  {
    data: "Warehouse Charges",
    title: "Warehouse Charges",
    renderer: makeCheckboxRenderer("Warehouse Charges"),
  },
  {
    data: "Custom Duties",
    title: "Custom Duties",
    renderer: makeCheckboxRenderer("Custom Duties"),
  },
  {
    data: "Card Payment",
    title: "Card Payment",
    renderer: makeValueRenderer("Card Payment"),
  },
  //
  {
    data: "Total Price",
    title: "Total Price",
    readOnly: true,
    renderer: makeValueRenderer("Total Price"),
  },
  {
    data: "Total Cost",
    title: "Total Cost",
    readOnly: true,
    renderer: makeValueRenderer("Total Cost"),
  },
  {
    data: "Total Cost+4%",
    title: "Total Cost+4%",
    readOnly: true,
    renderer: makeValueRenderer("Total Cost+4%"),
  },
  { data: "Gross Profit", title: "Gross Profit", readOnly: true },
  { data: "Gross Profit-4%", title: "Gross Profit-4%", readOnly: true },
  { data: "Profit %", title: "Profit %", disabled: true },

  { data: "Check/Invoice", title: "Check/Invoice" },
  { data: "Entry Check", title: "Entry Check" },
  { data: "Attached To Order", title: "Attached To Order" },
  { data: "Entry Reason", title: "Entry Reason" },
  { data: "Comment", title: "Comment" },
];
const financeColumnsOfSheet = allColumnsOfSheet.filter(
  (col) => !FINANCE_HIDDEN_FIELDS.has(col.data),
);
// Picked per render from the signed-in user's role, so switching accounts
// without a page reload shows the right columns
export const getColumnsOfSheet = (isFinance) =>
  isFinance ? financeColumnsOfSheet : allColumnsOfSheet;

export const DEFAULT_SHIPPING_ACCOUNT = "Our Account";
// New orders get the default Shipping A/C when none is set
export const withDefaultShippingAccount = (order) =>
  String(order?.["Shipping A/C"] || "").trim()
    ? order
    : { ...order, "Shipping A/C": DEFAULT_SHIPPING_ACCOUNT };

// Pre-filled values for the Add Order modal ("Charged Date" and "Order Date"
// are set to today when the modal opens)
export const defaultOrder = {
  "Order#": "",
  "Charged Date": "",
  "Lead Source": "PPC Direct",
  "Procured By": "Taha Waqar",
  "Order Date": "",
  "Refund Date": "",
  "Sales Agent": "",

  "Invoice#": "",
  "Invoice Link": "",

  "Order Source": "PPC Direct",
  "Payment Status": "Charged - Stripe",
  Brands: "",
  Category: "",
  "Part#": "",
  Qty: "",
  Condition: "REF",
  "Shipping A/C": DEFAULT_SHIPPING_ACCOUNT,
  "Bill to address": "",
  "Ship to address": "",
  City: "",
  State: "",
  Country: "USA",
  Carrier: "FedEx-Ground",
  Tracking: "",
  "Order Status": "",
  "Reasons (IF any)": "",
  Customer: "",
  "Customer Company": "",
  Email: "",
  Phone: "",
  "Customer PO#": "",
  Price: "",
  Shipping: "",
  Tax: "",
  Vendor: "",
  "Vendor order#": "",
  "Vendor Part#": "",
  "CC/Paypal 4%": "",
  "Charged Vendor": "",
  "Paid Via": "",
  Cost: "",
  "Vendor Shipping": "",
  "Vendor Tax": "",
  // "Total Price": "",
  // "Total Cost": "",
  // "Total Cost+4%": "",
  // "Gross Profit": "",
  // "Gross Profit-4%": "",
  // "Profit %": "",
  // new filds added on 2024-06-05 total cost
  "Courier Charges": "",
  "Sales Tax": "",
  "Warehouse Charges": "",
  "Custom Duties": "",
  // "Card Payment": "",
  //
  "Check/Invoice": "",
  "Entry Check": "",
  "Attached To Order": "",
  "Entry Reason": "",
  Comment: "",
};
export const FLAT_VALUE_FIELDS = [
  "Price",
  "Shipping",
  "Tax",
  "CC/Paypal 4%",
  "Cost",
  "Vendor Shipping",
  "Vendor Tax",
  "Courier Charges",
  "Sales Tax",
  "Warehouse Charges",
  "Custom Duties",
  "Card Payment",
  "Total Price",
  "Total Cost",
  "Total Cost+4%",
];
// Price/cost inputs accept digits with one decimal point.
// Pasted "$1,234.50" is cleaned to "1234.50"; anything else returns null (rejected).
export const sanitizePriceInput = (value) => {
  const cleaned = String(value ?? "").replace(/[$,\s]/g, "");
  return /^\d*\.?\d*$/.test(cleaned) ? cleaned : null;
};

// Empty or zero number fields are sent as "0.00" so the update treats them as zero
export const normalizeNumberFields = (order) => {
  if (!order || typeof order !== "object") return order;

  const next = { ...order };

  FLAT_VALUE_FIELDS.forEach((key) => {
    if (!(key in next)) return;
    const num = Number(String(next[key] ?? "").trim() || 0);
    if (!Number.isFinite(num) || num === 0) next[key] = "0.00";
  });

  return next;
};
export const flattenOrderValues = (order) => {
  if (!order || typeof order !== "object") return order;

  const next = { ...order };

  FLAT_VALUE_FIELDS.forEach((key) => {
    next[key] = String(getFieldValue(next[key]) ?? "0");
  });

  return next;
};

