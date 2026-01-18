import mongoose from "mongoose";

const DatasetSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true,
    },

    datasetId: {
      type: String,
      required: true,
    },

    name: {
      type: String,
      required: true,
    },

    originalFileName: {
      type: String,
    },

    // CSV metadata
    file: {
      sizeBytes: Number,
      format: {
        type: String,
        default: "csv",
      },
    },

    // Parsed metadata
    tableSchema: {
      columns: [String],
      columnCount: Number,
      inferredTypes: {
        type: Map,
        of: String,
        default: {},
      },
    },

    stats: {
      rowCount: Number,
      nullCounts: {
        type: Map,
        of: Number,
        default: {},
      },
    },

    // Business semantics (InsightPilot gold ✨)
    datasetType: {
      type: String,
      enum: ["sales", "marketing", "finance", "custom"],
    },

    primaryMetric: String,
    timeColumn: String,

    // Status
    status: {
      type: String,
      enum: ["processing", "ready", "failed"],
      default: "processing",
      index: true,
    },

    error: String,
  },
  { timestamps: true },
);

export const Dataset = mongoose.model("Dataset", DatasetSchema);
