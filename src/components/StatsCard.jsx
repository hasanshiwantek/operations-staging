import React from "react";

const StatsCard = ({ label, value, icon, alt }) => {
  return (
    <div className="bg-white px-4 py-3 rounded-xl shadow-sm border border-gray-100 min-w-0">
      <div className="flex items-start justify-between gap-2 mb-1.5">
        {/* Wraps instead of cutting the label off on narrow cards */}
        <p className="text-gray-500 text-xs leading-snug break-words min-w-0" title={label}>
          {label}
        </p>
        <img
          src={icon}
          alt={alt || `${label} icon`}
          className="w-6 h-6 shrink-0"
        />
      </div>
      <p className="text-lg font-semibold text-gray-900 truncate">{value}</p>
    </div>
  );
};

export default StatsCard;
