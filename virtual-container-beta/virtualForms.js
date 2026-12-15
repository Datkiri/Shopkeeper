/**
 * VirtualContainer-aware ActionFormData / ModalFormData — BETA UI LAYER ONLY.
 *
 * Chest UI screens are rendered through a real VirtualContainer that stays
 * open during a click handoff (see virtualChestForm.js). When a button opens an
 * ActionForm/ModalForm instead of another ChestFormData, the native form must
 * wait until the virtual screen actually closed; otherwise show() fails with
 * ContainerScreenOpen / PreviousScreenClosing and the transition breaks.
 *
 * build-beta.mjs rewrites the `@minecraft/server-ui` imports of main.js and
 * the extension screens to this module.
 */
import {
  ActionFormData as NativeActionFormData,
  ModalFormData as NativeModalFormData,
} from "@minecraft/server-ui";
import { wrapUiFormClass } from "./virtualChestForm.js";

export const ActionFormData = wrapUiFormClass(NativeActionFormData);
export const ModalFormData = wrapUiFormClass(NativeModalFormData);
