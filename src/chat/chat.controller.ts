import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { User } from '../users/entities/user.entity';
import { ChatService } from './chat.service';
import {
  ListMessagesQueryDto,
  PaginationQueryDto,
  PostMessageDto,
  SearchMessagesQueryDto,
  UpdateMessageDto,
  UploadFileDto,
  UrlPreviewQueryDto,
} from './dto/chat.dto';

const ok = <T>(data: T) => ({ success: true, data });

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

@ApiTags('Chat')
@ApiBearerAuth()
@Controller('api/chat')
@UseGuards(JwtAuthGuard)
// Until realtime exists the frontend polls, and a whole office can sit behind
// one IP — the global 100 req/min per IP would cut chat off almost at once.
@Throttle({ default: { limit: 1200, ttl: 60_000 } })
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  // ── Session ──────────────────────────────────────────────────────────

  @Post('session')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Ensure the chat account exists and a chat session is ready',
  })
  async startSession(@CurrentUser() user: User) {
    return ok(await this.chatService.startSession(user));
  }

  @Get('me')
  @ApiOperation({ summary: 'Chat profile of the current user' })
  async me(@CurrentUser() user: User) {
    return ok(await this.chatService.getProfile(user));
  }

  @Post('session/logout')
  @HttpCode(200)
  @ApiOperation({ summary: 'End the chat session' })
  async endSession(@CurrentUser() user: User) {
    await this.chatService.endSession(user);
    return ok(null);
  }

  // ── Rooms ────────────────────────────────────────────────────────────
  // GET and POST behave the same: get-or-create the room and join it.

  @Get('rooms/cabinet')
  @ApiOperation({ summary: 'Open the cabinet chat room' })
  async getCabinetRoom(@CurrentUser() user: User) {
    return ok(await this.chatService.openRoom(user, 'cabinet'));
  }

  @Post('rooms/cabinet')
  @HttpCode(200)
  @ApiOperation({ summary: 'Open the cabinet chat room' })
  async openCabinetRoom(@CurrentUser() user: User) {
    return ok(await this.chatService.openRoom(user, 'cabinet'));
  }

  @Get('rooms/project/:projectId')
  @ApiOperation({ summary: 'Open the chat room of a project' })
  async getProjectRoom(
    @CurrentUser() user: User,
    @Param('projectId') projectId: string,
  ) {
    return ok(await this.chatService.openRoom(user, 'project', projectId));
  }

  @Post('rooms/project/:projectId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Open the chat room of a project' })
  async openProjectRoom(
    @CurrentUser() user: User,
    @Param('projectId') projectId: string,
  ) {
    return ok(await this.chatService.openRoom(user, 'project', projectId));
  }

  @Get('rooms/program/:programId')
  @ApiOperation({ summary: 'Open the chat room of a program' })
  async getProgramRoom(
    @CurrentUser() user: User,
    @Param('programId') programId: string,
  ) {
    return ok(await this.chatService.openRoom(user, 'program', programId));
  }

  @Post('rooms/program/:programId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Open the chat room of a program' })
  async openProgramRoom(
    @CurrentUser() user: User,
    @Param('programId') programId: string,
  ) {
    return ok(await this.chatService.openRoom(user, 'program', programId));
  }

  @Get('rooms/action/:actionId')
  @ApiOperation({ summary: 'Open the chat room of a post-cabinet action' })
  async getActionRoom(
    @CurrentUser() user: User,
    @Param('actionId') actionId: string,
  ) {
    return ok(await this.chatService.openRoom(user, 'action', actionId));
  }

  @Post('rooms/action/:actionId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Open the chat room of a post-cabinet action' })
  async openActionRoom(
    @CurrentUser() user: User,
    @Param('actionId') actionId: string,
  ) {
    return ok(await this.chatService.openRoom(user, 'action', actionId));
  }

  // ── Messages ─────────────────────────────────────────────────────────

  @Get('rooms/:roomId/messages')
  @ApiOperation({
    summary: 'List messages, newest first — or only changes with ?since=',
  })
  @ApiParam({ name: 'roomId', description: '`roomId` from a rooms endpoint' })
  async listMessages(
    @CurrentUser() user: User,
    @Param('roomId') roomId: string,
    @Query() query: ListMessagesQueryDto,
  ) {
    return ok(await this.chatService.listMessages(user, roomId, query));
  }

  @Post('rooms/:roomId/messages')
  @ApiOperation({ summary: 'Send a message, or a thread reply with tmid' })
  async postMessage(
    @CurrentUser() user: User,
    @Param('roomId') roomId: string,
    @Body() body: PostMessageDto,
  ) {
    return ok(
      await this.chatService.postMessage(user, roomId, body.text, body.tmid),
    );
  }

  @Get('rooms/:roomId/search')
  @ApiOperation({ summary: 'Search messages in a room' })
  async searchMessages(
    @CurrentUser() user: User,
    @Param('roomId') roomId: string,
    @Query() query: SearchMessagesQueryDto,
  ) {
    return ok(
      await this.chatService.searchMessages(user, roomId, query.q, query),
    );
  }

  @Patch('messages/:messageId')
  @ApiOperation({ summary: 'Edit a message' })
  async updateMessage(
    @CurrentUser() user: User,
    @Param('messageId') messageId: string,
    @Body() body: UpdateMessageDto,
  ) {
    return ok(await this.chatService.updateMessage(user, messageId, body.text));
  }

  @Delete('messages/:messageId')
  @ApiOperation({ summary: 'Delete a message' })
  async deleteMessage(
    @CurrentUser() user: User,
    @Param('messageId') messageId: string,
  ) {
    await this.chatService.deleteMessage(user, messageId);
    return ok(null);
  }

  @Get('messages/:tmid/thread')
  @ApiOperation({ summary: 'Replies in a thread' })
  async getThread(
    @CurrentUser() user: User,
    @Param('tmid') tmid: string,
    @Query() query: PaginationQueryDto,
  ) {
    return ok(await this.chatService.getThread(user, tmid, query));
  }

  // ── Files and link previews ──────────────────────────────────────────

  @Post('rooms/:roomId/files')
  @ApiOperation({
    summary: 'Upload a file into a room (multipart, field "file")',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        text: { type: 'string' },
        tmid: { type: 'string' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    }),
  )
  async uploadFile(
    @CurrentUser() user: User,
    @Param('roomId') roomId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: UploadFileDto,
  ) {
    if (!file) throw new BadRequestException('A "file" part is required');
    return ok(await this.chatService.uploadFile(user, roomId, file, body));
  }

  @Get('files/:fileId')
  @ApiOperation({ summary: 'Download or preview an uploaded file' })
  async downloadFile(
    @CurrentUser() user: User,
    @Param('fileId') fileId: string,
    @Res() res: Response,
  ) {
    const file = await this.chatService.downloadFile(user, fileId);
    const name = file.fileName ?? fileId;
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');

    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', file.buffer.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
    res.end(file.buffer);
  }

  @Get('rooms/:roomId/url-preview')
  @ApiOperation({ summary: 'Link preview for a URL posted in a room' })
  async getUrlPreview(
    @CurrentUser() user: User,
    @Param('roomId') roomId: string,
    @Query() query: UrlPreviewQueryDto,
  ) {
    return ok(await this.chatService.getUrlPreview(user, roomId, query.url));
  }

  // ── Members, unread, read receipts ───────────────────────────────────

  @Get('rooms/:roomId/members')
  @ApiOperation({ summary: 'Members of a room' })
  async listMembers(
    @CurrentUser() user: User,
    @Param('roomId') roomId: string,
    @Query() query: PaginationQueryDto,
  ) {
    return ok(await this.chatService.listMembers(user, roomId, query));
  }

  @Get('rooms/:roomId/counters')
  @ApiOperation({ summary: 'Unread counters of a room for the current user' })
  async getCounters(
    @CurrentUser() user: User,
    @Param('roomId') roomId: string,
  ) {
    return ok(await this.chatService.getCounters(user, roomId));
  }

  @Post('rooms/:roomId/read')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark a room as read' })
  async markRead(@CurrentUser() user: User, @Param('roomId') roomId: string) {
    await this.chatService.markRead(user, roomId);
    return ok(null);
  }
}
