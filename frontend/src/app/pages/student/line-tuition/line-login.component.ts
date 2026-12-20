import { Component, EventEmitter, Input, OnDestroy, Output, inject } from '@angular/core';
import { ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { Subject, takeUntil } from 'rxjs';
import { AuthService } from '../../../services/auth.service';

@Component({
  standalone: true,
  selector: 'app-line-login',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './line-login.component.html',
  styleUrls: ['./line-link.css', './line-login.component.css']
})
export class LineLoginComponent implements OnDestroy {
  @Input() lineQuery: Record<string, string> = {};
  @Output() authenticated = new EventEmitter<void>();
  private readonly auth = inject(AuthService);
  private readonly fb = inject(FormBuilder).nonNullable;
  private readonly destroy$ = new Subject<void>();
  private userId = '';
  readonly credentials = this.fb.group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', Validators.required]
  });
  readonly otp = this.fb.control('', [Validators.required, Validators.pattern(/^\d{6}$/)]);
  readonly passwordAgain = this.fb.control('', Validators.required);
  step: 'login' | 'otp' | 'password' = 'login';
  error = '';
  busy = false;
  reveal = false;

  login(): void {
    if (this.busy) return;
    const { email, password } = this.credentials.controls;
    email.setValue(email.value.trim());
    this.error = '';
    if (this.credentials.invalid) {
      this.credentials.markAllAsTouched();
      return;
    }
    this.busy = true;
    this.auth.login(this.credentials.getRawValue()).pipe(takeUntil(this.destroy$)).subscribe({
      next: result => {
        this.busy = false;
        password.reset();
        if (result.token) this.authenticated.emit();
        else if (result.requireOtp && result.userId) {
          this.userId = result.userId;
          this.changeStep('otp');
        } else this.error = 'เข้าสู่ระบบไม่สำเร็จ กรุณาลองอีกครั้ง';
      },
      error: err => this.failed(err)
    });
  }

  changeStep(step: 'login' | 'otp' | 'password'): void {
    this.step = step;
    this.error = '';
    this.reveal = false;
    this.otp.reset();
    this.passwordAgain.reset();
    if (step === 'login') {
      this.userId = '';
      localStorage.removeItem('tempUserId');
    }
  }

  verify(): void {
    if (this.busy || !this.userId) return;
    const useOtp = this.step === 'otp';
    const field = useOtp ? this.otp : this.passwordAgain;
    if (field.invalid) {
      this.error = useOtp ? 'กรุณากรอกรหัสให้ครบ 6 หลัก' : 'กรุณากรอกรหัสผ่านอีกครั้ง';
      return;
    }
    this.error = '';
    this.busy = true;
    const request = useOtp
      ? this.auth.verifyTotp(this.userId, field.value)
      : this.auth.verifyPasswordTwoFactor(this.userId, field.value);
    request.pipe(takeUntil(this.destroy$)).subscribe({
      next: result => {
        this.busy = false;
        field.reset();
        if (result.data.token) this.authenticated.emit();
        else this.error = 'ยืนยันตัวตนไม่สำเร็จ กรุณาลองอีกครั้ง';
      },
      error: err => { field.reset(); this.failed(err); }
    });
  }

  private failed(err: HttpErrorResponse): void {
    this.busy = false;
    this.reveal = false;
    if (err.status === 401) {
      this.error = this.step === 'otp' ? 'รหัสไม่ถูกต้องหรือหมดอายุ ลองใช้รหัสล่าสุด'
        : this.step === 'password' ? 'รหัสผ่านไม่ถูกต้อง' : 'อีเมลหรือรหัสผ่านไม่ถูกต้อง';
    } else if (err.error?.message === 'Account is inactive') {
      this.error = 'บัญชีนี้ยังไม่เปิดใช้งาน กรุณาติดต่อสถาบัน';
    } else {
      this.error = err.status === 403 ? 'กรุณาติดต่อสถาบันเพื่อตรวจสอบบัญชีนักเรียน'
        : err.status === 429 ? 'ลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอสักครู่'
        : 'เชื่อมต่อ KMS ไม่สำเร็จ กรุณาลองอีกครั้ง';
    }
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }
}
