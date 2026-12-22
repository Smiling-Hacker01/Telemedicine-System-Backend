import { FastifyRequest, FastifyReply } from "fastify";
import { searchService, SearchService } from "./search.service.js";
import type { SearchDoctorsInput } from "./search.schemas.js";

export class SearchController {
  constructor(private service: SearchService = searchService) {}

  searchDoctors = async (
    request: FastifyRequest<{ Querystring: SearchDoctorsInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.searchDoctors(request.query);

    return reply.status(200).send({
      success: true,
      data: result.items,
      meta: result.meta,
      correlationId: request.correlationId,
    });
  };
}

export const searchController = new SearchController();
