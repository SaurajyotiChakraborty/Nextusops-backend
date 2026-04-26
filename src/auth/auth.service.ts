import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
  ) {}

  async validateOrCreateUser(clerkId: string, email: string, name?: string) {
    let user = await this.prisma.user.findUnique({
      where: { clerkId },
    });

    if (!user) {
      user = await this.prisma.user.create({
        data: {
          clerkId,
          email,
          name,
        },
      });
    }

    return user;
  }

  async generateToken(userId: string, clerkId: string) {
    const payload = { sub: clerkId, userId };
    return {
      access_token: this.jwtService.sign(payload),
    };
  }

  async getUserByClerkId(clerkId: string) {
    return this.prisma.user.findUnique({
      where: { clerkId },
      include: {
        teamMembers: {
          include: {
            team: true,
          },
        },
      },
    });
  }

  async updateUserProfile(
    clerkId: string,
    data: {
      name?: string;
      imageUrl?: string;
      notifyDeployments?: boolean;
      notifyAIOps?: boolean;
    },
  ) {
    return this.prisma.user.update({
      where: { clerkId },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.imageUrl !== undefined && { imageUrl: data.imageUrl }),
        ...(data.notifyDeployments !== undefined && {
          notifyDeployments: data.notifyDeployments,
        }),
        ...(data.notifyAIOps !== undefined && {
          notifyAIOps: data.notifyAIOps,
        }),
      },
    });
  }

  async deleteUser(clerkId: string) {
    return this.prisma.user.delete({
      where: { clerkId },
    });
  }
}
