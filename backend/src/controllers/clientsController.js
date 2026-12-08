import { reportService as defaultReportService } from "../services/reportService.js";
import { getRequiredOrganizationId } from "../middleware/authMiddleware.js";

export function createClientsController(service = defaultReportService) {
  return {
    async list(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const clients = await service.listClients({ organizationId });
        res.json({ success: true, clients });
      } catch (err) {
        next(err);
      }
    },

    async getById(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const client = await service.getClientById(req.params.clientId, {
          organizationId,
        });
        res.json({ success: true, client });
      } catch (err) {
        next(err);
      }
    },

    async create(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const client = await service.createClient(req.body, {
          organizationId,
          createdByUid: req.user?.uid || "",
        });
        res.status(201).json({ success: true, client });
      } catch (err) {
        next(err);
      }
    },

    async update(req, res, next) {
      try {
        const organizationId = getRequiredOrganizationId(req);
        const client = await service.updateClient(
          req.params.clientId,
          req.body,
          { organizationId }
        );
        res.json({ success: true, client });
      } catch (err) {
        next(err);
      }
    },
  };
}
