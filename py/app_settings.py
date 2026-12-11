"""
アプリの設定(フォントサイズ・読み上げ設定など)や、読み上げ速度の
キャリブレーション結果(経験値)をJSONファイルに保存・読み込みする機能。

このファイルはTkinter(画面表示)に一切依存しない。
records_store.pyと同じ方針で、エラーはmessageboxを出さずに例外として
そのまま呼び出し元(main.py)に伝える。
"""

import os
import json


BASE_DIR=os.path.dirname(os.path.abspath(__file__))
SETTINGS_FILE=os.path.join(BASE_DIR,"settings.json")


def load_settings():
    """設定ファイルを読み込んで辞書で返す。
    ファイルが無い/壊れている場合は、空の辞書を返す
    (呼び出し側はキーが無い場合に備えて既定値を使うこと)。"""
    if not os.path.exists(SETTINGS_FILE):
        return {}
    try:
        with open(SETTINGS_FILE,"r",encoding="utf-8") as f:
            data=json.load(f)
        if not isinstance(data,dict):
            return {}
        return data
    except (OSError,json.JSONDecodeError):
        return {}


def save_settings(data):
    """設定を辞書ごとJSONファイルへ保存する。
    失敗した場合はOSErrorがそのまま送出される。"""
    with open(SETTINGS_FILE,"w",encoding="utf-8") as f:
        json.dump(data,f,ensure_ascii=False,indent=2)
