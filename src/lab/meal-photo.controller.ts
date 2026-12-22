import { BadRequestException, CanActivate, Controller, Delete, ExecutionContext, Get, Header,
  HttpCode, Param, Put, Req, StreamableFile, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { AuthAccountParam } from '../auth/auth-account.decorator';
import { AuthAccount } from '../auth/auth.types';
import { BodyLabSessionGuard } from '../auth/body-lab-session.guard';
import { readMealJpeg } from './meal-photo-jpeg';
import { MealPhotoService } from './meal-photo.service';

function uuid(value: string) {
  if (value.length !== 36 || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) throw new BadRequestException();
  return value.toLowerCase();
}

export class PhotoSessionHeader implements CanActivate {
  canActivate(context: ExecutionContext) {
    const header = context.switchToHttp().getRequest<Request>().headers['x-body-lab-session'];
    if (typeof header !== 'string' || !header.trim()) throw new UnauthorizedException();
    return true;
  }
}

@Controller('lab/meals/:mealId/photos')
@UseGuards(PhotoSessionHeader, BodyLabSessionGuard)
export class MealPhotoController {
  constructor(private readonly photos: MealPhotoService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@AuthAccountParam() account: AuthAccount, @Param('mealId') meal: string) {
    return this.photos.available(() => this.photos.list(account.accountId, uuid(meal)));
  }

  @Get(':photoId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async get(@AuthAccountParam() account: AuthAccount, @Param('mealId') meal: string, @Param('photoId') photo: string) {
    const bytes = await this.photos.available(() => this.photos.get(account.accountId, uuid(meal), uuid(photo)));
    return new StreamableFile(bytes, { type: 'image/jpeg', length: bytes.length });
  }

  @Put(':photoId')
  @HttpCode(204)
  put(@AuthAccountParam() account: AuthAccount, @Param('mealId') meal: string,
    @Param('photoId') photo: string, @Req() req: Request) {
    return this.photos.available(() => this.photos.put(account.accountId, uuid(meal), uuid(photo), () => readMealJpeg(req)));
  }

  @Delete(':photoId')
  @HttpCode(204)
  remove(@AuthAccountParam() account: AuthAccount, @Param('mealId') meal: string, @Param('photoId') photo: string) {
    return this.photos.available(() => this.photos.remove(account.accountId, uuid(meal), uuid(photo)));
  }
}
