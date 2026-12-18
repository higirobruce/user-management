import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { RocketChatClient } from './rocketchat.client';

@Module({
  imports: [
    // Rocket.Chat sits on the same host; anything slower than this is down.
    HttpModule.register({ timeout: 15_000, maxRedirects: 0 }),
    ConfigModule,
    TypeOrmModule.forFeature([User]),
  ],
  controllers: [ChatController],
  providers: [ChatService, RocketChatClient],
  // UsersService keeps chat accounts in step with OPM users.
  exports: [ChatService],
})
export class ChatModule {}
