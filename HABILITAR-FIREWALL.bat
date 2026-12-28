@echo off
title Habilitar Puerto 3000 para Celulares - Sarmiento POS
echo Agregando regla al Firewall de Windows para permitir conexion de mozos en el puerto 3000...
netsh advfirewall firewall delete rule name="Sarmiento POS Local (Puerto 3000)" >nul 2>&1
netsh advfirewall firewall add rule name="Sarmiento POS Local (Puerto 3000)" dir=in action=allow protocol=TCP localport=3000 profile=private,domain
if %errorlevel% equ 0 (
  echo.
  echo [OK] Firewall configurado correctamente! Los celulares ya pueden conectarse por Wi-Fi.
) else (
  echo.
  echo [ATENCION] Hace clic derecho en este archivo y elegi "Ejecutar como administrador".
)
echo.
pause
