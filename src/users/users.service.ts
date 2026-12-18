import { v4 as uuidv4 } from 'uuid';
import { authenticator } from 'otplib';
import { JwtService } from '@nestjs/jwt';
import { ChangePasswordDto } from './dto/change-password.dto';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { User, UserRole, UserStatus } from './entities/user.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EmailNotificationService } from 'src/email-notification/email-notification.service';
import { isUUID } from 'class-validator';
import { ConfigService } from '@nestjs/config';
import { ChatService } from '../chat/chat.service';

authenticator.options = { step: 120, window: 2 };

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User) private readonly userRepository: Repository<User>,
    private readonly jwtService: JwtService,
    private readonly emailNotificationService: EmailNotificationService,
    private readonly configService: ConfigService,
    private readonly chatService: ChatService,
  ) {}

  async generateTwoFactorSecret(user: User) {
    const secret = authenticator.generateSecret();
    await this.userRepository.update(user.id, { twoFactorSecret: secret });
    return secret;
  }

  async enableTwoFactorAuthentication(user: User) {
    await this.userRepository.update(user.id, {
      twoFactorSecret: user.email,
      isTwoFactorEnabled: true,
    });
  }

  async sendTwoFactorCode(user: User): Promise<void> {
    const otp = authenticator.generate(user.email);
    const htmlContent = `
      <h1>Your 2FA Code</h1>
      <p>Your two-factor authentication code is: <strong>${otp}</strong></p>
      <p>This code is valid for only 10 minutes. Do not share it with anyone.</p>
    `;
    await this.emailNotificationService.sendGenericEmail(
      user.email,
      'Your 2FA Code',
      htmlContent,
      [],
      '',
    );
  }

  async create(createUserDto: CreateUserDto): Promise<User> {
    const existingUser = await this.userRepository.findOne({
      where: { email: createUserDto.email },
    });

    if (existingUser) {
      throw new BadRequestException('User with this email already exists');
    }

    const hashedPassword = await bcrypt.hash(createUserDto.password, 12);

    const user = this.userRepository.create({
      ...createUserDto,
      password: hashedPassword,
    });

    const saved = await this.userRepository.save(user);
    this.chatService.provisionAccount(saved);
    return saved;
  }

  async findAll(): Promise<User[]> {
    return this.userRepository.find({
      select: [
        'id',
        'firstName',
        'lastName',
        'email',
        'ministry',
        'role',
        'status',
        'createdAt',
        'updatedAt',
        'title',
      ],
    });
  }

  async findOne(id: string): Promise<User> {
    if (!isUUID(id)) {
      throw new BadRequestException('Invalid user ID');
    }
    const user = await this.userRepository.findOne({
      where: { id },
      select: [
        'id',
        'firstName',
        'lastName',
        'email',
        'ministry',
        'role',
        'status',
        'createdAt',
        'updatedAt',
        'title',
        'password',
        'isTwoFactorEnabled',
        'twoFactorSecret',
        'refreshToken',
      ],
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    //if id is not uuid

    return user;
  }

  async findByEmail(email: string): Promise<User> {
    const user = await this.userRepository.findOne({ where: { email } });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  async findUsersByIds(userIds: string[]): Promise<User[]> {
    return this.userRepository.find({ where: { id: In(userIds) } });
  }

  async findMinistryLeadership(ministry: string): Promise<{
    ministry: string;
    ministers: User[];
    permanentSecretaries: User[];
  }> {
    const trimmed = (ministry ?? '').trim();
    const leadership = await this.userRepository
      .createQueryBuilder('user')
      .where('LOWER(user.ministry) = LOWER(:ministry)', { ministry: trimmed })
      .andWhere('user.status = :status', { status: UserStatus.ACTIVE })
      .andWhere('user.role IN (:...roles)', {
        roles: [UserRole.MINISTER, UserRole.PS],
      })
      .getMany();

    return {
      ministry: trimmed,
      ministers: leadership.filter((u) => u.role === UserRole.MINISTER),
      permanentSecretaries: leadership.filter((u) => u.role === UserRole.PS),
    };
  }

  async findAllMinistryLeadership(): Promise<
    {
      ministry: string;
      ministers: User[];
      permanentSecretaries: User[];
    }[]
  > {
    const leaders = await this.userRepository.find({
      where: {
        status: UserStatus.ACTIVE,
        role: In([UserRole.MINISTER, UserRole.PS]),
      },
    });

    const grouped = new Map<
      string,
      { ministry: string; ministers: User[]; permanentSecretaries: User[] }
    >();
    for (const user of leaders) {
      const key = (user.ministry ?? '').trim();
      if (!key) continue;
      const bucket = grouped.get(key.toLowerCase()) ?? {
        ministry: key,
        ministers: [],
        permanentSecretaries: [],
      };
      if (user.role === UserRole.MINISTER) bucket.ministers.push(user);
      else if (user.role === UserRole.PS)
        bucket.permanentSecretaries.push(user);
      grouped.set(key.toLowerCase(), bucket);
    }
    return Array.from(grouped.values());
  }

  async update(id: string, updateUserDto: UpdateUserDto): Promise<User> {
    const user = await this.findOne(id);

    if (updateUserDto.email && updateUserDto.email !== user.email) {
      const existingUser = await this.userRepository.findOne({
        where: { email: updateUserDto.email },
      });

      if (existingUser) {
        throw new BadRequestException('User with this email already exists');
      }
    }

    const previous = {
      status: user.status,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
    };
    Object.assign(user, updateUserDto);
    const saved = await this.userRepository.save(user);
    if (
      saved.email !== previous.email ||
      saved.firstName !== previous.firstName ||
      saved.lastName !== previous.lastName
    ) {
      await this.chatService.syncAccountProfile(saved, previous.email);
    }
    if (saved.status !== previous.status) {
      await this.chatService.setAccountActive(
        saved,
        saved.status === UserStatus.ACTIVE,
      );
    }
    return saved;
  }

  async requestPasswordChange(email: string): Promise<void> {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) {
      return;
    }

    const resetToken = uuidv4();
    const resetTokenExpires = new Date(Date.now() + 3600000); // 1 hour from now

    user.passwordResetToken = resetToken;
    user.passwordResetExpires = resetTokenExpires;
    await this.userRepository.save(user);
    const forgotPasswordUrl = `${this.configService.get('FORGOT_PASSWORD_URL')}?token=${resetToken}`;

    this.emailNotificationService.sendGenericEmail(
      email,
      'Password Change Request',
      `
        <p>You have requested a password change.</p>
        <p>Please click the link below to reset your password:</p>
        <p><a href="${forgotPasswordUrl}">${forgotPasswordUrl}</a></p>
        <p>If you did not request this change, please contact support immediately.</p>
      `,
      [],
      '',
    );
  }

  async resetPassword(token: string, password: string): Promise<void> {
    const user = await this.userRepository.findOne({
      where: { passwordResetToken: token },
    });

    if (!user || user.passwordResetExpires < new Date()) {
      throw new Error('Invalid or expired password reset token');
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    user.password = hashedPassword;
    user.passwordResetToken = null;
    user.passwordResetExpires = null;
    user.refreshToken = null; // Invalidate all sessions
    await this.userRepository.save(user);
  }

  async changePassword(
    userId: string,
    changePasswordDto: ChangePasswordDto,
  ): Promise<void> {
    const user = await this.userRepository.findOne({ where: { id: userId } });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const isCurrentPasswordValid = await bcrypt.compare(
      changePasswordDto.currentPassword,
      user.password,
    );

    if (!isCurrentPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    const hashedNewPassword = await bcrypt.hash(
      changePasswordDto.newPassword,
      12,
    );

    user.password = hashedNewPassword;
    user.refreshToken = null; // Invalidate all sessions

    await this.userRepository.save(user);
  }

  async remove(id: string): Promise<void> {
    const user = await this.findOne(id);
    // remove() strips the id from the entity it is given.
    const removed = { ...user } as User;
    await this.userRepository.remove(user);
    // Deactivated, not deleted: deleting a chat account can take the
    // person's messages out of shared rooms with it.
    await this.chatService.setAccountActive(removed, false);
  }

  async deactivate(id: string): Promise<User> {
    const user = await this.findOne(id);
    user.status = UserStatus.INACTIVE;
    user.refreshToken = null; // Invalidate all sessions
    const saved = await this.userRepository.save(user);
    await this.chatService.setAccountActive(saved, false);
    return saved;
  }

  async activate(id: string): Promise<User> {
    const user = await this.findOne(id);
    user.status = UserStatus.ACTIVE;
    const saved = await this.userRepository.save(user);
    await this.chatService.setAccountActive(saved, true);
    return saved;
  }

  async verifyTwoFactorAuthentication(
    user: User,
    otp: string,
  ): Promise<boolean> {
    return authenticator.verify({
      token: otp,
      secret: user.email,
    });
  }
}
