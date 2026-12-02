import { reportService as defaultReportService } from "../services/reportService.js";

export function createClientsController(service = defaultReportService) {
  return {
    async list(req, res, next) {
      try {
        const clients = await service.listClients();
        res.json({ success: true, clients });
      } catch (err) {
        next(err);
      }
    },

    async getById(req, res, next) {
      try {
        const client = await service.getClientById(req.params.clientId);
        res.json({ success: true, client });
      } catch (err) {
        next(err);
      }
    },

    async create(req, res, next) {
      try {
        const client = await service.createClient(req.body);
        res.status(201).json({ success: true, client });
      } catch (err) {
        next(err);
      }
    },

    async update(req, res, next) {
      try {
        const client = await service.updateClient(req.params.clientId, req.body);
        res.json({ success: true, client });
      } catch (err) {
        next(err);
      }
    },
  };
}
