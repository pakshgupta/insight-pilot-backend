import { pool } from "../config/dbConfig.js";

// services/DatasetService.js
class DatasetService {
  async getDatasetMetadataById(datasetId) {
    const result = await pool.query(
      "SELECT * FROM dataset_metadata_view WHERE id = $1",
      [datasetId],
    );

    if (result.rows.length === 0) {
      return null;
    }

    return result.rows[0];
  }
}

export default DatasetService;
